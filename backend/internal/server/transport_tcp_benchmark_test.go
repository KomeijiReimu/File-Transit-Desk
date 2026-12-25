package server

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/valyala/fasthttp"
)

// Accept exactly one TCP connection. A closed keep-alive must fail the sample,
// not silently reconnect. Join the server before the fixture removes its files.
func transportTCPConn(b *testing.B, handle fasthttp.RequestHandler) net.Conn {
	b.Helper()
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		b.Fatal(err)
	}
	defer ln.Close()
	if err := ln.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		b.Fatal(err)
	}
	client, err := net.DialTimeout("tcp4", ln.Addr().String(), 10*time.Second)
	if err != nil {
		b.Fatal(err)
	}
	peer, err := ln.AcceptTCP()
	if err != nil {
		client.Close()
		b.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		srv := fasthttp.Server{Handler: handle}
		done <- srv.ServeConn(peer)
	}()
	b.Cleanup(func() {
		client.Close()
		if err := <-done; err != nil && !b.Failed() {
			b.Errorf("serve download connection: %v", err)
		}
	})
	return client
}

// Compare against the legacy Fiber file cache on Linux only: on Windows its
// retained handles can prevent TempDir cleanup. Sample the new version on both.
func BenchmarkTransportTCP(b *testing.B) {
	const size = 16 << 20
	data := make([]byte, size)
	for i := 0; i < len(data); i += 8 {
		binary.LittleEndian.PutUint64(data[i:], uint64(i)) // Detect wrong Range offsets.
	}
	for _, tc := range []struct {
		name                  string
		status, start, length int
	}{
		{"full", http.StatusOK, 0, size},
		{"range", http.StatusPartialContent, 7 << 20, 1 << 20},
	} {
		b.Run(tc.name, func(b *testing.B) {
			f := newTransitFixture(b, false)
			path := filepath.Join(f.root, "transport.bin")
			if err := os.WriteFile(path, data, 0600); err != nil {
				b.Fatal(err)
			}
			hash, info, err := fileSHA256HexWithInfo(path)
			if err != nil {
				b.Fatal(err)
			}
			lease := store.DownloadLease{
				Hash: security.HashToken("transport"), Source: "session", DirID: "default", Path: "transport.bin",
				ResourceFingerprint: f.fingerprint, FileSize: size, FileMtime: normalizedFileMtime(info),
				FileSHA256: sql.NullString{String: hash, Valid: true}, ExpiresAt: time.Now().Add(time.Hour),
			}
			if err := f.db.CreateDownloadLease(&lease); err != nil {
				b.Fatal(err)
			}

			conn := transportTCPConn(b, f.handle)
			reader := bufio.NewReader(conn)
			var rangeHeader, contentRange string
			if tc.status == http.StatusPartialContent {
				end := tc.start + tc.length - 1
				rangeHeader = fmt.Sprintf("Range: bytes=%d-%d\r\n", tc.start, end)
				contentRange = fmt.Sprintf("bytes %d-%d/%d", tc.start, end, size)
			}
			request := []byte("GET /api/files/download-by-lease?lease=transport HTTP/1.1\r\nHost: " + conn.RemoteAddr().String() + "\r\n" + rangeHeader + "\r\n")
			download := func(dst io.Writer) {
				if err := conn.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
					b.Fatal(err)
				}
				if _, err := conn.Write(request); err != nil {
					b.Fatal(err)
				}
				resp, err := http.ReadResponse(reader, nil)
				if err != nil {
					b.Fatal(err)
				}
				if resp.Proto != "HTTP/1.1" || resp.Close || resp.StatusCode != tc.status ||
					resp.ContentLength != int64(tc.length) || resp.Header.Get("Content-Range") != contentRange {
					resp.Body.Close()
					b.Fatalf("unexpected response: %s %s close=%t length=%d range=%q", resp.Proto, resp.Status, resp.Close, resp.ContentLength, resp.Header.Get("Content-Range"))
				}
				n, err := io.Copy(dst, resp.Body)
				closeErr := resp.Body.Close()
				if err != nil || closeErr != nil || n != int64(tc.length) {
					b.Fatalf("download: bytes=%d read=%v close=%v", n, err, closeErr)
				}
			}

			// Exclude first-use hash verification, audit and payload comparison.
			var warm bytes.Buffer
			warm.Grow(tc.length)
			download(&warm)
			if !bytes.Equal(warm.Bytes(), data[tc.start:tc.start+tc.length]) {
				b.Fatal("incorrect download content")
			}
			b.SetBytes(int64(tc.length))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				download(io.Discard)
			}
			b.StopTimer()
		})
	}
}
