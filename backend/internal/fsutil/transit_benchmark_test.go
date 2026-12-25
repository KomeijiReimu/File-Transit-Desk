package fsutil

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

// Use a fixed permutation: lexical order and the position of directories affect
// sort cost. The synthetic cases isolate listing work from filesystem latency.
func BenchmarkTransitDirectory(b *testing.B) {
	for _, size := range []int{1000, 10000, 50000} {
		if size == 50000 && testing.Short() {
			continue
		}
		entries := make([]os.DirEntry, size)
		for i, n := range rand.New(rand.NewSource(42)).Perm(size) {
			entry := fakeDirEntry{name: fmt.Sprintf("Report-%06d.txt", n), size: 4096}
			if n%10 == 0 {
				entry.mode = os.ModeDir
			}
			entries[i] = entry
		}
		for _, limit := range []int{size, 5000} {
			if limit > size {
				continue
			}
			b.Run(fmt.Sprintf("synthetic=%d/limit=%d", size, limit), func(b *testing.B) {
				benchmarkTransitList(b, b.TempDir(), size, limit, func(string) (DirectoryReader, error) {
					return &fakeDirectoryReader{entries: entries}, nil
				})
			})
		}
	}
	b.Run("disk=1000", func(b *testing.B) {
		root := b.TempDir()
		for i := 0; i < 1000; i++ {
			if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("Report-%06d.txt", i)), nil, 0600); err != nil {
				b.Fatal(err)
			}
		}
		benchmarkTransitList(b, root, 1000, 1000, nil)
	})
}

func benchmarkTransitList(b *testing.B, root string, size, limit int, open func(string) (DirectoryReader, error)) {
	opts := ListOptions{ScanLimit: limit, Page: 1, PageSize: 100, OpenDir: open}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		result, err := ListDirectory(root, "", opts)
		if err != nil || result.ScannedEntries != limit || result.Truncated != (size > limit) || len(result.Entries) != 100 || !result.Entries[0].MetadataKnown {
			b.Fatalf("listing: scanned=%d truncated=%t returned=%d error=%v", result.ScannedEntries, result.Truncated, len(result.Entries), err)
		}
	}
}
