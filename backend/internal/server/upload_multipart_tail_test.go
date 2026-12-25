package server

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"filetrans-backend/internal/store"
)

const leaseMultipartType = "multipart/form-data; boundary=tail"
const leaseFileHeader = "--tail\r\nContent-Disposition: form-data; name=\"files\"; filename=\"payload.txt\"\r\n\r\n"
const leaseFieldHeader = "--tail\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\n"

func multipartLeaseRuntime(t *testing.T) (*Runtime, string) {
	t.Helper()
	root := t.TempDir()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	rt, err := NewRuntimeWithOptions(testConfig(root), st, "", Options{DevFrontendPort: 5173})
	if err != nil {
		st.DB.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := rt.Shutdown(); err != nil {
			t.Error(err)
		}
	})
	if err := st.CreateSession("user-sid", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	return rt, root
}

func TestMultipartLeaseValidatesTailBeforeCommit(t *testing.T) {
	rt, root := multipartLeaseRuntime(t)
	var commits atomic.Int32
	rt.server.beforeUploadFinalCommit = func() { commits.Add(1) }
	for _, tc := range []struct {
		name, tail string
		status     int
	}{
		{"missing", "", 400},
		{"headers-missing", "--tail\r\n", 400},
		{"headers-truncated", "--tail\r\nContent-Disposition: form-data; name=\"note\"\r\n", 400},
		{"text-truncated", leaseFieldHeader + "unfinished", 400},
		{"oversized-field", leaseFieldHeader + strings.Repeat("x", 4097) + "\r\n--tail--\r\n", 413},
		{"second-file", leaseFileHeader + "extra\r\n--tail--\r\n", 413},
		{"text", leaseFieldHeader + "ok\r\n--tail--\r\n", 200},
		{"no-final-newline", "--tail--", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			name := tc.name + ".txt"
			lease := createTestUploadLease(t, rt.App, name, 5)
			body := leaseFileHeader + "hello\r\n" + tc.tail
			req := httptest.NewRequest(http.MethodPost, lease.UploadURL, strings.NewReader(body))
			req.Header.Set("Content-Type", leaseMultipartType)
			req.Header.Set("Authorization", "Bearer "+lease.Lease)
			commits.Store(0)
			resp, err := rt.App.Test(req, 3000)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.status {
				t.Fatalf("status=%d, want %d", resp.StatusCode, tc.status)
			}
			data, err := os.ReadFile(filepath.Join(root, name))
			if tc.status == 200 {
				if err != nil || string(data) != "hello" || commits.Load() != 1 {
					t.Fatalf("invalid publication: %q err=%v commits=%d", data, err, commits.Load())
				}
				checkOperation(t, rt.App, lease.OperationToken, "completed", name, false)
			} else {
				if !os.IsNotExist(err) || commits.Load() != 0 || !resp.Close {
					t.Fatalf("invalid tail reached commit or kept connection: err=%v commits=%d close=%v", err, commits.Load(), resp.Close)
				}
				checkOperation(t, rt.App, lease.OperationToken, "failed", "", false)
			}
			assertNoUploadTempFiles(t, root)
		})
	}
}

func TestMultipartLeasePausedTailRemainsCancelable(t *testing.T) {
	rt, root := multipartLeaseRuntime(t)
	payload := strings.Repeat("x", 32<<10)
	lease := createTestUploadLease(t, rt.App, "paused.txt", int64(len(payload)))
	oversize := createTestUploadLease(t, rt.App, "oversize.txt", 5)
	var commits atomic.Int32
	rt.server.beforeUploadFinalCommit = func() { commits.Add(1) }
	base, done := startRuntimeListener(t, rt)
	defer func() {
		if err := rt.Shutdown(); err != nil {
			t.Error(err)
		}
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	start := func(lease uploadLeaseResponse, partial string) net.Conn {
		t.Helper()
		conn, err := net.Dial("tcp", strings.TrimPrefix(base, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
			t.Fatal(err)
		}
		_, err = fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer %s\r\nContent-Type: %s\r\nContent-Length: %d\r\n\r\n%s", lease.UploadURL, lease.Lease, leaseMultipartType, len(partial)+4096, partial)
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	// Send all file bytes and the next delimiter, but withhold the next
	// header. The file reader has finished; NextPart is blocked on the wire.
	conn := start(lease, leaseFileHeader+payload+"\r\n--tail\r\nContent-Disposition: ")
	defer conn.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		rec := waitForRegisteredUpload(t, rt.server, "paused.txt")
		if rec.TransferredBytes == int64(len(payload)) && rec.Cancelable {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("file did not finish reading while cancelable: %+v", rec)
		}
		time.Sleep(time.Millisecond)
	}
	checkOperation(t, rt.App, lease.OperationToken, "uploading", "", false)
	checkOperation(t, rt.App, lease.OperationToken, "cancelled", "", true)
	if _, err := io.ReadAll(conn); err != nil {
		if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
			t.Fatal("cancel did not interrupt blocked tail read")
		}
	}
	assertNoUploadTempFiles(t, root)
	if _, err := os.Stat(filepath.Join(root, "paused.txt")); !os.IsNotExist(err) || commits.Load() != 0 {
		t.Fatalf("paused upload reached publication: err=%v commits=%d", err, commits.Load())
	}
	// An oversized first part must be rejected without waiting for its end.
	bad := start(oversize, leaseFileHeader+payload)
	defer bad.Close()
	resp, err := http.ReadResponse(bufio.NewReader(bad), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 413 || !resp.Close || commits.Load() != 0 {
		t.Fatalf("unexpected early rejection: status=%d close=%v commits=%d", resp.StatusCode, resp.Close, commits.Load())
	}
	assertNoUploadTempFiles(t, root)
}
