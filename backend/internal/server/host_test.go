package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/store"
)

func TestHostRejectsLinkedRecoverySnapshot(t *testing.T) {
	root := t.TempDir()
	s := &Server{hostPrivateDir: filepath.Join(root, "private")}
	snapshot := filepath.Join(s.hostPrivateDir, ".host-rollback", "config.yaml")
	if err := os.MkdirAll(filepath.Dir(snapshot), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(snapshot, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "outside.txt")
	if err := os.Link(snapshot, alias); err != nil {
		t.Skipf("hard links unavailable: %v", err)
	}
	if err := s.validateHostProtectedPath(config.Dir{Path: alias, Type: config.ResourceFile}); err == nil {
		t.Fatal("shared a hard link to the recovery snapshot")
	}
}

func TestOriginGuardMatchesFiberCaseHandling(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	app := New(testConfig(t.TempDir()), st)
	req := httptest.NewRequest(http.MethodPost, "/API/auth/logout/", nil)
	req.Header.Set("Origin", "https://other.example")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("unexpected status: %d", resp.StatusCode)
	}
}

func TestHostActiveOnlyTransfers(t *testing.T) {
	registry := newTransferRegistry()
	r := &Runtime{server: &Server{transfers: registry}, active: 10}
	if n := r.HostActive(); n != 0 {
		t.Fatalf("counted %d HTTP requests as transfers", n)
	}
	for _, status := range []transferStatus{transferActive, transferCanceling, transferFailed, transferCompleted} {
		registry.add(&transferRecord{ID: string(status), Status: status})
	}
	if n := r.HostActive(); n != 2 {
		t.Fatalf("expected only active and draining transfers, got %d", n)
	}
}

func TestHostTransferEstimates(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		name       string
		age, idle  time.Duration
		bestEffort bool
		want       int64
	}{
		{"active", 2 * time.Second, 0, false, 1024},
		{"first chunk", time.Millisecond, 0, false, 0},
		{"stalled", 6 * time.Second, 4 * time.Second, false, 0},
		{"unmetered", 2 * time.Second, 0, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			registry := newTransferRegistry()
			registry.add(&transferRecord{ID: "one", Status: transferActive, BestEffort: tc.bestEffort,
				StartedAt: now.Add(-tc.age), UpdatedAt: now.Add(-tc.idle),
				AverageSpeedBps: 1024, TransferredBytes: 2048, TotalBytes: 8192})
			items := registry.hostSnapshot()
			if len(items) != 1 || items[0].AverageBps != tc.want || items[0].BestEffort != tc.bestEffort {
				t.Fatalf("unexpected progress: %+v", items)
			}
		})
	}
}
