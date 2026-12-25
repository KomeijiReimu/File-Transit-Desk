package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestControlAuthorization(t *testing.T) {
	d := &control{address: "127.0.0.1:38100"}
	url, err := d.launchURL()
	if err != nil {
		t.Fatal(err)
	}
	_, key, ok := strings.Cut(url, "#key=")
	if !ok || len(key) < 32 {
		t.Fatal("missing fragment capability")
	}
	call := func(method, path, host, origin, session string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://"+host+"/control/api/"+path, strings.NewReader(`{"key":"`+key+`"}`))
		r.Header.Set("Content-Type", "application/json")
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if session != "" {
			r.Header.Set("Authorization", "Bearer "+session)
		}
		r.AddCookie(&http.Cookie{Name: "sid", Value: "admin"})
		w := httptest.NewRecorder()
		d.ServeHTTP(w, r)
		return w
	}
	origin := "http://" + d.address
	for _, bad := range []string{"", "null", "https://" + d.address, "http://127.0.0.1:38101", "http://example.org"} {
		if call("POST", "exchange", d.address, bad, "").Code != 403 {
			t.Errorf("origin accepted: %q", bad)
		}
	}
	if call("POST", "exchange", "other:38100", origin, "").Code != 403 {
		t.Error("bad host accepted")
	}
	if call("GET", "system", d.address, "", "").Code != 401 {
		t.Fatal("cookie accepted")
	}
	w := call("POST", "exchange", d.address, origin, "")
	var result struct{ Session string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Session == "" {
		t.Fatal("no control session")
	}
	if call("POST", "exchange", d.address, origin, "").Code != 401 {
		t.Fatal("reused initial credential")
	}
	if call("GET", "system", d.address, "", result.Session).Code != 200 {
		t.Fatal("session invalid")
	}
	if call("POST", "stop", d.address, "", result.Session).Code != 403 {
		t.Fatal("mutation accepted without Origin")
	}
	d.sessionExpires = time.Now().Add(-time.Second)
	if call("GET", "system", d.address, "", result.Session).Code != 401 {
		t.Fatal("expired session accepted")
	}
}

func TestControlKeyRedeemedOnce(t *testing.T) {
	d := &control{address: "127.0.0.1:38100"}
	u, _ := d.launchURL()
	_, key, _ := strings.Cut(u, "#key=")
	var n atomic.Int32
	var wg sync.WaitGroup
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, ok := d.exchange(key); ok {
				n.Add(1)
			}
		}()
	}
	wg.Wait()
	if n.Load() != 1 {
		t.Fatalf("%d sessions", n.Load())
	}
}
