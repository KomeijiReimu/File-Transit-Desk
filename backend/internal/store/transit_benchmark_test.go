package store

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func BenchmarkTransitSQLiteMixed(b *testing.B) {
	s, err := Open(filepath.Join(b.TempDir(), "mixed.db"), 64)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { s.DB.Close() })
	expires := time.Now().Add(time.Hour)
	if err := s.CreateSession("bench", expires, "user", "synthetic"); err != nil {
		b.Fatal(err)
	}
	lease := DownloadLease{
		Hash: "bench", Source: "session", DirID: "default", Path: "sample.bin",
		FileMtime: time.Now(), FileSHA256: sql.NullString{Valid: true}, ExpiresAt: expires,
	}
	if err := s.CreateDownloadLease(&lease); err != nil {
		b.Fatal(err)
	}
	s.SetAuditPolicy(64, 16)
	for i := 0; i < 64; i++ {
		if err := s.Audit("download", "127.0.0.1", "sample.bin"); err != nil {
			b.Fatal(err)
		}
	}
	before := s.DB.Stats()
	b.ReportAllocs()
	b.ResetTimer()
	// One op is a complete mix, not a request. This keeps the ratio constant
	// across calibrations and allows concurrent workers to contend for SQLite.
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			if _, err := s.Session("bench"); err != nil {
				b.Error(err)
				return
			}
			if _, err := s.DownloadLeaseByHash("bench"); err != nil {
				b.Error(err)
				return
			}
			if err := s.TouchSession("bench", time.Now(), expires); err != nil {
				b.Error(err)
				return
			}
			if err := s.Audit("download", "127.0.0.1", "sample.bin"); err != nil {
				b.Error(err)
				return
			}
			rows, _, err := s.AuditLogsPageFiltered(10, 0, AuditLogFilter{Keyword: "sample"})
			if err != nil || len(rows) != 10 {
				b.Errorf("audit page: rows=%d error=%v", len(rows), err)
				return
			}
		}
	})
	b.StopTimer()
	after := s.DB.Stats()
	b.ReportMetric(float64(after.WaitCount-before.WaitCount)/float64(b.N), "waits/op")
	b.ReportMetric(float64(after.WaitDuration-before.WaitDuration)/float64(b.N), "wait-ns/op")
}
