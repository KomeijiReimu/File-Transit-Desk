package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"filetrans-backend/internal/host"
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

func TestControlCommandsRequireCompleteBody(t *testing.T) {
	var quit atomic.Bool
	d := &control{engine: &host.Controller{}, quit: func() { quit.Store(true) }}
	// A closed engine makes an accidental start observable without binding a data port.
	if err := d.engine.Close(); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(d)
	d.address = srv.Listener.Addr().String()
	u, err := d.launchURL()
	if err != nil {
		t.Fatal(err)
	}
	_, key, _ := strings.Cut(u, "#key=")
	session, ok := d.exchange(key)
	if !ok {
		t.Fatal("session exchange failed")
	}
	srv.Start()
	defer srv.Close()
	for _, cmd := range []string{"start", "stop", "stop-now", "quit"} {
		for _, body := range []string{"", "{", "null", `{"extra":1}`, `{} {}`} {
			r := httptest.NewRequest(http.MethodPost, srv.URL+"/control/api/"+cmd, strings.NewReader(body))
			r.Header.Set("Origin", srv.URL)
			r.Header.Set("Authorization", "Bearer "+session)
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			d.ServeHTTP(w, r)
			if exited := quit.Swap(false); w.Code != http.StatusBadRequest || exited {
				t.Errorf("%s accepted invalid body %q: %d, quit=%t", cmd, body, w.Code, exited)
			}
		}
	}

	// Split headers from the payload on a real closing connection. The handler
	// must ask for the payload before executing quit or sending a final response.
	conn, err := net.DialTimeout("tcp", d.address, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	_, err = fmt.Fprintf(conn, "POST /control/api/quit HTTP/1.1\r\nHost: %s\r\nOrigin: %s\r\nAuthorization: Bearer %s\r\n"+
		"Content-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\nExpect: 100-continue\r\n\r\n", d.address, srv.URL, session)
	if err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(conn)
	check := func(status int, exited bool) {
		t.Helper()
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status || quit.Load() != exited {
			t.Fatalf("status=%d, quit=%t; want %d, %t", res.StatusCode, quit.Load(), status, exited)
		}
	}
	check(http.StatusContinue, false)
	if _, err := conn.Write([]byte("{}")); err != nil {
		t.Fatal(err)
	}
	check(http.StatusOK, true)
}
