package server

import (
	"bytes"
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"

	"github.com/valyala/fasthttp"
)

func BenchmarkTransitRegistry(b *testing.B) {
	for _, active := range []int{8, 128} {
		b.Run(fmt.Sprintf("active=%d", active), func(b *testing.B) {
			r := newTransferRegistry()
			ids := make([]string, active)
			for i := range ids {
				ids[i] = fmt.Sprintf("upload-%d", i)
				r.add(&transferRecord{ID: ids[i], Type: "upload", Status: transferActive})
			}
			var workers atomic.Uint32
			b.ReportAllocs()
			b.ResetTimer()
			b.RunParallel(func(pb *testing.PB) {
				worker := int(workers.Add(1) - 1)
				id := ids[worker%active]
				download := fmt.Sprintf("download-%d", worker)
				for pb.Next() {
					r.add(&transferRecord{ID: download, Type: "download", Status: transferActive})
					for i := 0; i < 32; i++ {
						r.update(id, func(rec *transferRecord) {
							rec.TransferredBytes += 256 << 10
							rec.UpdatedAt = time.Now()
						})
					}
					if len(r.list()) <= active {
						b.Error("missing active download")
						return
					}
					r.remove(download)
				}
			})
			b.StopTimer()
			var total int64
			for _, rec := range r.list() {
				total += rec.TransferredBytes
			}
			if total != int64(b.N)*32*(256<<10) || len(r.list()) != active {
				b.Fatal("incorrect progress or leaked registrations")
			}
		})
	}
}

type transitFixture struct {
	root, fingerprint string
	db                *store.Store
	handle            fasthttp.RequestHandler
}

func newTransitFixture(b *testing.B, strict bool) transitFixture {
	b.Helper()
	root := b.TempDir()
	db, err := store.Open(filepath.Join(b.TempDir(), "transfers.db"), 64)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { db.DB.Close() })
	cfg := testConfig(root)
	cfg.Downloads.VerifyHashOnEveryRequest = strict
	cfg.Audit.Retain, cfg.Audit.PruneEveryWrites = 64, 16
	dir, ok := cfg.Dir("default")
	if !ok {
		b.Fatal("missing test directory")
	}
	app := New(cfg, db)
	b.Cleanup(func() { app.Shutdown() })
	return transitFixture{root, resourceAuthorizationFingerprint(dir), db, app.Handler()}
}

// Drive the normal Fiber routes without a TCP listener or app.Test's HTTP
// serialization buffers. Match fasthttp's post-response cleanup lifecycle.
func BenchmarkTransitDownload(b *testing.B) {
	const size = 1 << 20
	for _, tc := range []struct {
		name, byteRange string
		strict          bool
		status, length  int
	}{
		{"full", "", false, http.StatusOK, size},
		{"range", "bytes=65536-131071", false, http.StatusPartialContent, 65536},
		{"range-strict", "bytes=65536-131071", true, http.StatusPartialContent, 65536},
	} {
		b.Run(tc.name, func(b *testing.B) {
			f := newTransitFixture(b, tc.strict)
			path := filepath.Join(f.root, "sample.bin")
			if err := os.WriteFile(path, bytes.Repeat([]byte("abcdefgh"), size/8), 0600); err != nil {
				b.Fatal(err)
			}
			hash, info, err := fileSHA256HexWithInfo(path)
			if err != nil {
				b.Fatal(err)
			}
			lease := store.DownloadLease{
				Hash: security.HashToken("benchmark"), Source: "session", DirID: "default", Path: "sample.bin",
				ResourceFingerprint: f.fingerprint, FileSize: size, FileMtime: normalizedFileMtime(info),
				FileSHA256: sql.NullString{String: hash, Valid: true}, ExpiresAt: time.Now().Add(time.Hour),
			}
			if err := f.db.CreateDownloadLease(&lease); err != nil {
				b.Fatal(err)
			}
			run := func() {
				var req fasthttp.Request
				req.SetRequestURI("/api/files/download-by-lease?lease=benchmark")
				if tc.byteRange != "" {
					req.Header.Set("Range", tc.byteRange)
				}
				var ctx fasthttp.RequestCtx
				ctx.Init(&req, nil, nil)
				defer ctx.ResetUserValues()
				defer ctx.Response.Reset()
				f.handle(&ctx)
				if ctx.Response.StatusCode() != tc.status || !ctx.Response.IsBodyStream() {
					b.Fatalf("expected streamed status %d, got %d", tc.status, ctx.Response.StatusCode())
				}
				if tc.byteRange != "" && string(ctx.Response.Header.Peek("Content-Range")) != "bytes 65536-131071/1048576" {
					b.Fatal("incorrect Content-Range")
				}
				n, err := io.Copy(io.Discard, ctx.Response.BodyStream())
				if err != nil || n != int64(tc.length) {
					b.Fatalf("download: bytes=%d error=%v", n, err)
				}
			}
			run() // Exclude first-use verification and audit from steady-state Range.
			b.ReportAllocs()
			b.SetBytes(int64(tc.length))
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				run()
			}
		})
	}
}

// Observe the handler's own read loop, not just the last non-empty read:
// the final chunk has been written and accounted for when it asks for EOF.
type transitUploadBody struct {
	reader     bytes.Reader
	first, eof time.Time
}

func (r *transitUploadBody) Read(p []byte) (int, error) {
	if r.first.IsZero() {
		r.first = time.Now()
	}
	n, err := r.reader.Read(p)
	if err == io.EOF {
		r.eof = time.Now()
	}
	return n, err
}

func (f transitFixture) uploadLease(plain string, size int) store.UploadLease {
	return store.UploadLease{
		Hash: security.HashToken(plain), Source: "session", SessionID: "benchmark", DirID: "default",
		ResourceFingerprint: f.fingerprint, FileName: "upload.bin", FileSize: int64(size), ExpiresAt: time.Now().Add(time.Hour),
	}
}

// Run both upload benchmarks with fixed iteration counts to bound writes.
// Keep the original lease-to-removal workload in the overall timer.
func BenchmarkTransitRawUpload(b *testing.B) {
	f := newTransitFixture(b, false)
	data := bytes.Repeat([]byte("abcdefgh"), 1<<17)
	path := filepath.Join(f.root, "upload.bin")
	var issue, admit, stream, reply, cleanup time.Duration
	b.ReportAllocs()
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		plain := fmt.Sprintf("bench-%d", i)
		lease := f.uploadLease(plain, len(data))
		if err := f.db.CreateUploadLease(&lease); err != nil {
			b.Fatal(err)
		}
		issued := time.Now()
		var req fasthttp.Request
		req.SetRequestURI("/api/files/upload-raw-by-lease")
		req.Header.SetMethod(http.MethodPost)
		req.Header.Set("Authorization", "Bearer "+plain)
		var ctx fasthttp.RequestCtx
		ctx.Init(&req, nil, nil)
		body := &transitUploadBody{}
		body.reader.Reset(data)
		ctx.Request.SetBodyStream(body, len(data))
		f.handle(&ctx)
		returned := time.Now()
		status := ctx.Response.StatusCode()
		ctx.Request.Reset()
		ctx.Response.Reset()
		ctx.ResetUserValues()
		if status != http.StatusOK {
			b.Fatalf("upload status: %d", status)
		}
		if body.first.IsZero() || body.eof.IsZero() || body.reader.Len() != 0 {
			b.Fatal("upload stream not read through EOF")
		}
		info, err := os.Stat(path)
		if err != nil || info.Size() != int64(len(data)) {
			b.Fatalf("upload file missing or wrong size: %v", err)
		}
		if err := os.Remove(path); err != nil {
			b.Fatal(err)
		}
		cleanup += time.Since(returned)
		issue += issued.Sub(start)
		admit += body.first.Sub(issued)
		stream += body.eof.Sub(body.first)
		reply += returned.Sub(body.eof)
	}
	b.StopTimer()
	b.ReportMetric(float64(issue)/float64(b.N), "lease-ns/op")
	b.ReportMetric(float64(admit)/float64(b.N), "admit-ns/op")
	b.ReportMetric(float64(stream)/float64(b.N), "stream-ns/op")
	b.ReportMetric(float64(reply)/float64(b.N), "reply-ns/op")
	b.ReportMetric(float64(cleanup)/float64(b.N), "cleanup-ns/op")
}

// Independent primitive costs, not additional stages of RawUpload. In
// particular, explicit file Sync is a probe, not part of the raw handler.
func BenchmarkTransitUploadPrimitives(b *testing.B) {
	f := newTransitFixture(b, false)
	key, err := f.db.UploadTempKey()
	if err != nil || len(key) != 32 {
		b.Fatalf("upload temp key unavailable: %v", err)
	}
	s := &Server{uploadTempKey: key}
	data := bytes.Repeat([]byte("abcdefgh"), 1<<17)
	buf := new(uploadBuffer)
	path := filepath.Join(f.root, "upload.bin")
	var create, copyBody, syncFile, fence, publish, receipt time.Duration
	run := func(i int) {
		lease := f.uploadLease(fmt.Sprintf("bench-%d", i), len(data))
		if err := f.db.CreateUploadLease(&lease); err != nil {
			b.Fatal(err)
		}
		if _, err := f.db.ReserveUploadLease(lease.Hash, time.Now()); err != nil {
			b.Fatal(err)
		}

		start := time.Now()
		tmp, err := s.createUploadTemp(f.root)
		create += time.Since(start)
		if err != nil {
			b.Fatal(err)
		}
		defer tmp.discard()
		// Hide WriterTo and ReaderFrom so CopyBuffer uses the raw chunk size.
		start = time.Now()
		n, err := io.CopyBuffer(struct{ io.Writer }{tmp}, struct{ io.Reader }{bytes.NewReader(data)}, buf[:])
		copyBody += time.Since(start)
		if err != nil || n != lease.FileSize {
			b.Fatalf("upload copy: bytes=%d error=%v", n, err)
		}
		if err := tmp.Chmod(0600); err != nil {
			b.Fatal(err)
		}
		start = time.Now()
		if err := tmp.Sync(); err != nil {
			b.Fatal(err)
		}
		syncFile += time.Since(start)
		if err := tmp.Close(); err != nil {
			b.Fatal(err)
		}
		start = time.Now()
		if err := f.db.BeginUploadCommit(lease.ID); err != nil {
			b.Fatal(err)
		}
		fence += time.Since(start)
		start = time.Now()
		if !sameUploadFile(tmp.path, tmp.info) {
			b.Fatal("upload staging file changed")
		}
		ok, err := promoteUploadNoReplace(tmp.path, path)
		publish += time.Since(start)
		if !ok || err != nil {
			b.Fatalf("upload publication failed: %v", err)
		}
		useDetail := fmt.Sprintf("票据 #%d", lease.ID)
		start = time.Now()
		if err := f.db.CompleteRawUpload(lease.ID, lease.FileName, "127.0.0.1", "目录 default，路径 /，上传 1 个文件", useDetail); err != nil {
			b.Fatal(err)
		}
		receipt += time.Since(start)
		info, err := os.Stat(path)
		if err != nil || info.Size() != n || !os.SameFile(info, tmp.info) {
			b.Fatalf("incorrect published file: %v", err)
		}
		if err := os.Remove(path); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		run(i)
	}
	b.StopTimer()
	b.ReportMetric(float64(create)/float64(b.N), "temp-ns/op")
	b.ReportMetric(float64(copyBody)/float64(b.N), "copy-ns/op")
	b.ReportMetric(float64(syncFile)/float64(b.N), "sync-ns/op")
	b.ReportMetric(float64(fence)/float64(b.N), "fence-ns/op")
	b.ReportMetric(float64(publish)/float64(b.N), "publish-ns/op")
	b.ReportMetric(float64(receipt)/float64(b.N), "receipt-audit-ns/op")
}
