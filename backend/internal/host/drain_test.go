package host

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/config"

	"github.com/valyala/fasthttp"
)

func drainHost(t *testing.T, files ...config.Dir) (*Controller, string) {
	t.Helper()
	c := newHost(t, filepath.Join(t.TempDir(), "host"))
	s := c.State().Settings
	port, l := localPort(t)
	_ = l.Close()
	s.Host, s.Port = "127.0.0.1", port
	s.Resources = append(s.Resources, files...)
	if err := c.Save(s); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	return c, strings.TrimPrefix(c.State().Addresses[0], "http://")
}

func dialDrain(t *testing.T, addr string) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return conn
}

// Model fasthttp setting the next keepalive deadline and waiting for a
// request immediately before the draining goroutine shuts down reads.
type rearmedConn struct {
	*net.TCPConn
	read chan error
}

func (c *rearmedConn) CloseRead() error {
	if err := c.SetReadDeadline(time.Now().Add(time.Minute)); err != nil {
		c.read <- err
		return err
	}
	go func() {
		_, err := c.Read(make([]byte, 1))
		c.read <- err
	}()
	// Let the OS receive become pending, as opposed to a read issued after
	// shutdown (which Windows would reject immediately).
	time.Sleep(30 * time.Millisecond)
	return c.TCPConn.CloseRead()
}

func TestDrainKeepaliveDeadlineReset(t *testing.T) {
	_, listener := localPort(t)
	defer listener.Close()
	l := &readyListener{Listener: listener, ready: make(chan struct{})}
	dialDrain(t, listener.Addr().String())
	conn, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	peer := &rearmedConn{conn.(*net.TCPConn), make(chan error, 1)}
	l.track(peer, fasthttp.StateNew)
	defer l.track(peer, fasthttp.StateClosed)
	l.stopReads()
	select {
	case err := <-peer.read:
		if err == nil {
			t.Fatal("unexpected keepalive data")
		}
	case <-time.After(time.Second):
		t.Fatal("keepalive reset rearmed an idle read after drain")
	}
}

func TestDrainIdleConnections(t *testing.T) {
	for _, kind := range []string{"preconnect", "partial-header", "keepalive"} {
		t.Run(kind, func(t *testing.T) {
			c, addr := drainHost(t)
			conn := dialDrain(t, addr)
			switch kind {
			case "partial-header":
				if _, err := fmt.Fprintf(conn, "GET /api/health HTTP/1.1\r\nHost: %s\r\nX-Partial: ", addr); err != nil {
					t.Fatal(err)
				}
			case "keepalive":
				if _, err := fmt.Fprintf(conn, "GET /api/health HTTP/1.1\r\nHost: %s\r\n\r\n", addr); err != nil {
					t.Fatal(err)
				}
				resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				if _, err := io.Copy(io.Discard, resp.Body); err != nil || resp.Close || resp.StatusCode != 200 {
					t.Fatalf("keepalive: %s close=%t err=%v", resp.Status, resp.Close, err)
				}
			}
			// A second connection completes a round trip after the first was accepted.
			request(t, c, "GET", "/api/health", "", 200)
			r := c.run
			start := time.Now()
			if err := c.Stop(); err != nil {
				t.Fatal(err)
			}
			requested := time.Since(start)
			select {
			case <-r.done:
				t.Logf("stop requested=%s total=%s", requested, time.Since(start))
				if r.err != nil || time.Since(start) > time.Second {
					t.Fatalf("slow or failed drain: %v", r.err)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("stop requested=%s still waiting at %s (active=%d)", requested, time.Since(start), c.State().Active)
			}
		})
	}
}

func awaitHostStop(t *testing.T, r *instance, started time.Time) {
	t.Helper()
	select {
	case <-r.done:
		t.Logf("stop complete after %s", time.Since(started))
		if r.err != nil || r.runtime.HostActive() != 0 || r.store.DB.Ping() == nil {
			t.Fatalf("incomplete cleanup: err=%v active=%d", r.err, r.runtime.HostActive())
		}
	case <-time.After(3 * time.Second):
		r.listener.mu.Lock()
		sealed, open := r.listener.closing, len(r.listener.open)
		r.listener.mu.Unlock()
		stack := make([]byte, 64<<10)
		n := runtime.Stack(stack, true)
		t.Fatalf("stop did not complete: sealed=%t open=%d active=%d\n%s", sealed, open, r.runtime.HostActive(), stack[:n])
	}
}

func TestDrainSlowRange(t *testing.T) {
	const size = 16 << 20
	path := filepath.Join(t.TempDir(), "range.bin")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size + 1); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	for _, force := range []bool{false, true} {
		t.Run(fmt.Sprintf("force=%t", force), func(t *testing.T) {
			c, addr := drainHost(t, config.Dir{Type: "file", Path: path, AllowDownload: true})
			r := c.run
			link, err := c.Link(c.State().Settings.Resources[1].ID, "download")
			if err != nil {
				t.Fatal(err)
			}
			lease := request(t, c, "POST", "/t/"+strings.TrimPrefix(link, "/share/")+"/download-lease", "", 200)
			var download struct{ URL string }
			if err := json.Unmarshal([]byte(lease), &download); err != nil {
				t.Fatal(err)
			}
			conn := dialDrain(t, addr)
			if _, err := fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: %s\r\nRange: bytes=1-%d\r\n\r\n", download.URL, addr, size); err != nil {
				t.Fatal(err)
			}
			resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != 206 || resp.ContentLength != size || r.runtime.HostActive() != 1 {
				t.Fatalf("not streaming a range: %s length=%d", resp.Status, resp.ContentLength)
			}
			defer resp.Body.Close()
			started := time.Now()
			if force {
				if err := c.StopNow(); err != nil {
					t.Fatal(err)
				}
				awaitHostStop(t, r, started)
				if n, err := io.Copy(io.Discard, resp.Body); err == nil || n >= size {
					t.Fatalf("download not interrupted: %d bytes err=%v", n, err)
				}
				return
			}
			if err := c.Stop(); err != nil {
				t.Fatal(err)
			}
			client := http.Client{Timeout: 2 * time.Second}
			rejected, err := client.Get("http://" + addr + "/t/new/info")
			if err != nil {
				t.Fatal(err)
			}
			defer rejected.Body.Close()
			if rejected.StatusCode != 503 || rejected.Header.Get("Retry-After") == "" || r.store.DB.Ping() != nil {
				t.Fatal("draining server must reject new work and keep the store open")
			}
			t.Logf("new work rejected after %s", time.Since(started))
			if n, err := io.Copy(io.Discard, resp.Body); err != nil || n != size {
				t.Fatalf("truncated range: %d bytes err=%v", n, err)
			}
			t.Logf("range complete after %s", time.Since(started))
			awaitHostStop(t, r, started)
		})
	}
}

func TestStopNowUpgradesStalledUpload(t *testing.T) {
	c, addr := drainHost(t)
	r := c.run
	link, err := c.Link("inbox", "upload")
	if err != nil {
		t.Fatal(err)
	}
	lease := request(t, c, "POST", "/t/"+strings.TrimPrefix(link, "/share/")+"/upload-lease", `{"fileName":"paused.bin","fileSize":1048576}`, 200)
	var upload struct{ Lease, RawUploadURL string }
	if err := json.Unmarshal([]byte(lease), &upload); err != nil {
		t.Fatal(err)
	}
	conn := dialDrain(t, addr)
	if _, err := fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 1048576\r\n\r\n%s", upload.RawUploadURL, addr, upload.Lease, strings.Repeat("x", 64<<10)); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		items := c.Transfers()
		if len(items) == 1 && items[0].FileName == "paused.bin" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no stalled upload: %+v", items)
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := c.Stop(); err != nil {
		t.Fatal(err)
	}
	if state := c.State(); state.Exiting || !state.Stopping || !state.WaitingForTransfers || state.Active != 1 || r.store.DB.Ping() != nil {
		t.Fatalf("lost upload during graceful stop: %+v", state)
	}
	started := time.Now()
	if err := c.StopNow(); err != nil {
		t.Fatal(err)
	}
	t.Logf("upgraded after %s", time.Since(started))
	if c.State().WaitingForTransfers {
		t.Fatal("still reporting a graceful wait after interruption")
	}
	awaitHostStop(t, r, started)
	if files, err := os.ReadDir(c.State().Inbox); err != nil || len(files) != 0 {
		t.Fatalf("unpublished files left behind: %v %v", files, err)
	}
	if err := c.StopNow(); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	request(t, c, "GET", "/api/health", "", 200)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if state := c.State(); !state.Exiting || state.Running || state.Stopping {
		t.Fatal("closed host must not offer a restart after draining")
	}
}
