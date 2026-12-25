package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestUploadOperationConcurrentClaimAndStaleCallbacks(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "upload.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	if err := st.CreateSession("sid", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	create := func(attempt string) error {
		return st.CreateUploadLeaseLimited(&UploadLease{Hash: attempt, SessionID: hashSessionID("sid"),
			OperationKey: "key", OperationTarget: "target", OperationTokenHash: "credential-" + attempt,
			ExpiresAt: time.Now().Add(time.Minute)}, 10, 10)
	}
	results := make(chan error, 2)
	for _, attempt := range []string{"a", "b"} {
		go func() { results <- create(attempt) }()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, ErrUploadOperationConflict) {
		t.Fatalf("expected a single winner: %v, %v", first, second)
	}
	var id int64
	var count int
	if err := st.DB.QueryRow(`SELECT count(*),max(id) FROM upload_leases`).Scan(&count, &id); err != nil || count != 1 {
		t.Fatalf("losing transaction left a lease: %d, %v", count, err)
	}
	if err := st.CancelUploadOperation(id); err != nil {
		t.Fatal(err)
	}
	if err := create("c"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReserveUploadLease("c", time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := st.FinishUploadOperation(id, ""); err != nil {
		t.Fatal(err)
	}
	if err := st.BeginUploadCommit(id); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("stale commit was allowed: %v", err)
	}
	op, err := st.UploadOperation("credential-c")
	if err != nil || op.State != "uploading" {
		t.Fatalf("stale callback affected new attempt: %+v, %v", op, err)
	}
}

func TestUploadOperationRecoveryFencesReplayAndRefundsOnlyUnpublished(t *testing.T) {
	path := filepath.Join(t.TempDir(), "upload.db")
	open := func() *Store {
		st, err := Open(path, 100)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.DB.Close() })
		return st
	}
	st := open()
	token := Token{Hash: "share", Type: "upload", DirID: "default", ExpiresAt: sql.NullTime{Time: time.Now().Add(72 * time.Hour), Valid: true}}
	if err := st.CreateToken(&token); err != nil {
		t.Fatal(err)
	}
	leaseFor := func(key, attempt string) UploadLease {
		return UploadLease{Source: "public_token", TokenID: sql.NullInt64{Int64: token.ID, Valid: true},
			DirID: "default", FileName: "file", FileSize: 5, ExpiresAt: time.Now().Add(time.Hour),
			Hash: key + attempt, OperationKey: key, OperationTokenHash: "credential-" + key + attempt, OperationTarget: "target"}
	}
	for _, state := range []string{"uploading", "committing", "completed"} {
		lease := leaseFor(state, "1")
		if err := st.CreateUploadLeaseLimited(&lease, 0, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := st.ReserveUploadLease(lease.Hash, time.Now()); err != nil {
			t.Fatal(err)
		}
		if _, err := st.ReserveUploadQuota(lease, 100); err != nil {
			t.Fatal(err)
		}
		if state != "uploading" {
			if err := st.BeginUploadCommit(lease.ID); err != nil {
				t.Fatal(err)
			}
			if err := st.CancelUploadOperation(lease.ID); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("cancel crossed commit fence: %v", err)
			}
		}
		if state == "completed" {
			if err := st.FinishUploadOperation(lease.ID, "file-1"); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := st.DeleteExpiredUploadLeases(time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := st.DB.Close(); err != nil {
		t.Fatal(err)
	}
	st = open()
	if op, err := st.UploadOperation(leaseFor("uploading", "1").OperationTokenHash); err != nil || op.State != "uploading" {
		t.Fatalf("opening an inspection connection must not recover active uploads: %+v, %v", op, err)
	}
	if err := st.RecoverUploadOperations(); err != nil {
		t.Fatal(err)
	}
	for key, expected := range map[string]string{"uploading": "failed", "committing": "unknown", "completed": "completed"} {
		op, err := st.UploadOperation(leaseFor(key, "1").OperationTokenHash)
		if err != nil || op.State != expected || (op.FileName == "file-1") != (expected == "completed") {
			t.Fatalf("recovered %s as %+v, %v", key, op, err)
		}
		retry := leaseFor(key, "2")
		err = st.CreateUploadLeaseLimited(&retry, 0, 0)
		if expected == "failed" {
			if err != nil {
				t.Fatalf("retry after precommit interruption failed: %v", err)
			}
		} else if !errors.Is(err, ErrUploadOperationConflict) {
			t.Fatalf("%s replay was not blocked: %v", key, err)
		}
	}
	current, err := st.TokenByID(token.ID)
	if err != nil || current.Uses != 2 || current.UploadedBytes != 10 {
		t.Fatalf("incorrect crash recovery quota: %+v, %v", current, err)
	}
	if err := st.DeleteExpiredUploadLeases(time.Now().Add(96 * time.Hour)); err != nil {
		t.Fatal(err)
	}
	var rows int
	if err := st.DB.QueryRow(`SELECT count(*) FROM upload_operations`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("expired history retained: %d, %v", rows, err)
	}
}
