package server

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/valyala/fasthttp"
)

func TestDownloadResponseOwnership(t *testing.T) {
	const content = "0123456789"
	for _, test := range []struct {
		method, byteRange  string
		status             int
		body, contentRange string
	}{
		{"GET", "", 200, content, ""},
		{"GET", "bytes=2-5", 206, "2345", "bytes 2-5/10"},
		{"GET", "bytes=-3", 206, "789", "bytes 7-9/10"},
		{"HEAD", "bytes=3-", 206, "", "bytes 3-9/10"},
		{"GET", "bytes=20-30", 416, "Range Not Satisfiable", "bytes */10"},
		{"GET", "", 304, "", ""},
	} {
		t.Run(test.method+"/"+http.StatusText(test.status)+"/"+test.byteRange, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "note.txt")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			app := fiber.New()
			app.Use(capabilityResponseHeaders)
			app.Get("/t/file", func(c *fiber.Ctx) error {
				current, err := os.Stat(path)
				if err != nil {
					return err
				}
				return sendDownload(c, path, current)
			})
			get := func(req *http.Request, status int, body string) *http.Response {
				t.Helper()
				resp, err := app.Test(req, -1)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				got, err := io.ReadAll(resp.Body)
				if err != nil || resp.StatusCode != status || string(got) != body {
					t.Fatalf("response: %s body=%q err=%v", resp.Status, got, err)
				}
				assertCapabilityHeaders(t, resp)
				return resp
			}
			req := httptest.NewRequest(test.method, "/t/file", nil)
			req.Header.Set("Range", test.byteRange)
			modified := info.ModTime().UTC().Format(http.TimeFormat)
			if test.status == 304 {
				req.Header.Set("If-Modified-Since", modified)
			}
			resp := get(req, test.status, test.body)
			if got := resp.Header.Get("Content-Range"); got != test.contentRange {
				t.Fatalf("Content-Range=%q want %q", got, test.contentRange)
			}
			if test.status == 200 || test.status == 206 {
				want := int64(len(test.body))
				if test.method == "HEAD" {
					want = 7
				}
				if resp.ContentLength != want || resp.Header.Get("Accept-Ranges") != "bytes" || resp.Header.Get("Last-Modified") != modified ||
					resp.Header.Get("Content-Disposition") != `attachment; filename="note.txt"` || resp.Header.Get("Content-Type") != "text/plain; charset=utf-8" {
					t.Fatalf("download headers: %v", resp.Header)
				}
			}
			// Windows must be able to rename immediately. On Unix an open handle
			// won't prevent rename, but a cached handle can return the old file.
			if err := os.Rename(path, path+".old"); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("abcdefghij"), 0600); err != nil {
				t.Fatal(err)
			}
			get(httptest.NewRequest("GET", "/t/file", nil), 200, "abcdefghij")
		})
	}
}

func TestDownloadResponseEmpty(t *testing.T) {
	for _, test := range []struct {
		method, byteRange  string
		status             int
		body, contentRange string
	}{
		{"GET", "", 200, "", ""},
		{"HEAD", "", 200, "", ""},
		{"GET", "bytes=0-0", 416, "Range Not Satisfiable", "bytes */0"},
		{"GET", "bytes=-1", 416, "Range Not Satisfiable", "bytes */0"},
	} {
		t.Run(test.method+"/"+test.byteRange, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "empty.txt")
			if err := os.WriteFile(path, nil, 0600); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			app := fiber.New()
			app.Use(capabilityResponseHeaders)
			app.Get("/t/file", func(c *fiber.Ctx) error { return sendDownload(c, path, info) })
			req := httptest.NewRequest(test.method, "/t/file", nil)
			if test.byteRange != "" {
				req.Header.Set("Range", test.byteRange)
			}
			resp, err := app.Test(req, -1)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != test.status || string(body) != test.body {
				t.Fatalf("response: %s body=%q err=%v", resp.Status, body, err)
			}
			assertCapabilityHeaders(t, resp)
			if resp.ContentLength != int64(len(test.body)) || resp.Header.Get("Content-Length") != strconv.Itoa(len(test.body)) ||
				resp.Header.Get("Content-Range") != test.contentRange || resp.Header.Get("Accept-Ranges") != "bytes" {
				t.Fatalf("empty file headers: %v", resp.Header)
			}
			if err := os.Rename(path, path+".old"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestDownloadResponseDisconnect(t *testing.T) {
	const size = 16 << 20
	path := filepath.Join(t.TempDir(), "partial.bin")
	if err := os.WriteFile(path, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client, err := net.DialTCP("tcp4", nil, ln.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	peer, err := ln.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	// Keep the response larger than the socket buffers. Abort with an RST
	// rather than letting the HTTP client drain the remaining response.
	if err := peer.SetWriteBuffer(8 << 10); err != nil {
		t.Fatal(err)
	}
	if err := client.SetReadBuffer(8 << 10); err != nil {
		t.Fatal(err)
	}
	if err := client.SetLinger(0); err != nil {
		t.Fatal(err)
	}
	if err := client.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	rt := newRuntime(nil)
	defer rt.cancel()
	s := &Server{transfers: newTransferRegistry()}
	app := fiber.New()
	app.Use(rt.requestAdmission)
	var file *os.File
	app.Get("/download", func(c *fiber.Ctx) error {
		if err := sendDownload(c, path, info); err != nil {
			return err
		}
		file = c.Response().BodyStream().(*downloadBody).R.(*os.File)
		s.registerDownloadTransfer(c, "session", "default", "partial.bin")
		return nil
	})
	server := &fasthttp.Server{Handler: app.Handler()}
	done := make(chan error, 1)
	go func() { done <- server.ServeConn(peer) }()
	if _, err := io.WriteString(client, "GET /download HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(client), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var prefix [5]byte
	if _, err := io.ReadFull(resp.Body, prefix[:]); err != nil || string(prefix[:]) != "first" || resp.StatusCode != 200 || resp.ContentLength != size {
		t.Fatalf("partial response: %s length=%d prefix=%q err=%v", resp.Status, resp.ContentLength, prefix, err)
	}
	if len(s.transfers.list()) != 1 {
		t.Fatal("expected an active download before disconnect")
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	// ServeConn returns only after fasthttp finishes response and user-value
	// cleanup. Do not shut the server down or retry the rename to release it.
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("server did not observe interrupted response")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server did not finish after disconnect")
	}
	if file == nil || file.Fd() != ^uintptr(0) || rt.active != 0 || len(s.transfers.list()) != 0 {
		t.Fatal("disconnect leaked file, admission or transfer")
	}
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
}
