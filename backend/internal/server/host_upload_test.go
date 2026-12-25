package server

import (
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/security"
	"filetrans-backend/internal/store"
)

func TestHostUploadWaitHandlesExpireBetweenParts(t *testing.T) {
	registry := newTransferRegistry()
	rt := &Runtime{server: &Server{transfers: registry}}
	interrupts := 0
	p := permitRec("private-permit", "private-dir", "private-fingerprint", "token", "private-owner")
	p.cancel = func() { interrupts++ }
	if err := registry.tryAcquireUploadPermit(p, uploadAdmissionLimits{}); err != nil {
		t.Fatal(err)
	}
	only := func() HostTransfer {
		t.Helper()
		items := rt.HostTransfers()
		if rt.HostActive() != 1 || len(items) != 1 {
			t.Fatalf("expected one request, got %d: %+v", rt.HostActive(), items)
		}
		return items[0]
	}
	first := only()
	if !first.Cancellable || first.ID == "" || first.Total >= 0 || first.Bytes != 0 || strings.Contains(fmt.Sprint(first), "private") || only() != first {
		t.Fatalf("unsafe or unstable wait: %+v", first)
	}
	registry.add(&transferRecord{ID: "part", PermitID: p.ID, Type: "upload", FileName: "first.txt", Status: transferActive, Cancelable: true, cancel: p.cancel, TransferredBytes: 7})
	if rec := only(); rec.ID != "part" || rec.Bytes != 7 || rt.HostCancel(first.ID) {
		t.Fatalf("waiting handle affected active file: %+v", rec)
	}
	registry.remove("part")
	next := only()
	if next.ID == first.ID || next.Bytes != 0 || rt.HostCancel(first.ID) || rt.HostCancel("part") || interrupts != 0 {
		t.Fatalf("old handle crossed file boundary: %+v", next)
	}
	if !rt.HostCancel(next.ID) || rt.HostCancel(next.ID) || interrupts != 1 || only().Cancellable {
		t.Fatal("wait interrupt was not single-use")
	}
	registry.releaseUploadPermit(p.ID)
	if rt.HostActive() != 0 || len(rt.HostTransfers()) != 0 || rt.HostCancel(next.ID) {
		t.Fatal("released request still visible or cancellable")
	}
}

func TestHostUploadWaitHonorsCommitFence(t *testing.T) {
	s, app, st, _, _ := newTransferGateTestServer(t)
	rt := &Runtime{server: s}
	if err := st.CreateSession("user-sid", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	issued := createTestUploadLease(t, app, "file.txt", 5)
	if rt.HostActive() != 0 || len(rt.HostTransfers()) != 0 {
		t.Fatal("unused lease was counted as an upload")
	}
	p := permitRec("permit", "default", "fingerprint", "session", "owner")
	p.cancel = func() { t.Fatal("interrupted a committing or completed lease") }
	if err := s.transfers.tryAcquireUploadPermit(p, uploadAdmissionLimits{}); err != nil {
		t.Fatal(err)
	}
	defer s.transfers.releaseUploadPermit(p.ID)
	lease, err := s.startUploadLease(security.HashToken(issued.Lease), p.ID)
	if err != nil {
		t.Fatal(err)
	}
	wait := rt.HostTransfers()[0]
	if err := st.BeginUploadCommit(lease.ID); err != nil {
		t.Fatal(err)
	}
	if rt.HostCancel(wait.ID) {
		t.Fatal("generic cancel bypassed failed lease cancellation CAS")
	}
	s.transfers.markLeasePublished(p.ID, lease.ID)
	if err := st.FinishUploadOperation(lease.ID, "file.txt"); err != nil {
		t.Fatal(err)
	}
	if rt.HostTransfers()[0].Cancellable || rt.HostCancel(wait.ID) {
		t.Fatal("published lease became cancellable again")
	}
	checkOperation(t, app, issued.OperationToken, "completed", "file.txt", false)
}

func TestHostCancelStalledMultipartDuringDrain(t *testing.T) {
	for _, stage := range []string{"header", "between-parts", "form-field", "lease-header"} {
		t.Run(stage, func(t *testing.T) {
			root, db := t.TempDir(), filepath.Join(t.TempDir(), "host.db")
			cfg := testConfig(root)
			cfg.Storage.UploadMaxFileMB, cfg.Storage.UploadMaxMB, cfg.Tokens.UploadMaxMB = 1, 4, 4
			st, err := store.Open(db, 100)
			if err != nil {
				t.Fatal(err)
			}
			rt, err := NewRuntimeWithOptions(cfg, st, "", Options{DevFrontendPort: 5173})
			if err != nil {
				st.DB.Close()
				t.Fatal(err)
			}
			defer rt.Shutdown()
			var lease uploadLeaseResponse
			token := store.Token{Hash: security.HashToken("paused"), Type: "upload", DirID: "default", MaxUses: 1,
				ResourceFingerprint: testResourceFingerprint(t, cfg, "default"), ExpiresAt: sqlNullTime(time.Now().Add(time.Hour))}
			endpoint, auth := "/t/paused/upload", ""
			if stage == "lease-header" {
				if err := st.CreateSession("user-sid", time.Now().Add(time.Hour), "user", ""); err != nil {
					t.Fatal(err)
				}
				lease = createTestUploadLease(t, rt.App, "first.txt", 5)
				endpoint, auth = lease.UploadURL, "Authorization: Bearer "+lease.Lease+"\r\n"
			} else if err := st.CreateToken(&token); err != nil {
				t.Fatal(err)
			}
			base, served := startRuntimeListener(t, rt)
			addr := strings.TrimPrefix(base, "http://")
			conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
				t.Fatal(err)
			}
			const length = 2 << 20
			const part = "--pause\r\nContent-Disposition: form-data; name=\"file\"; filename=\"first.txt\"\r\n\r\n"
			body := "--pause\r\nX-Incomplete: " + strings.Repeat("x", 32<<10)
			switch stage {
			case "between-parts":
				body = part + "hello\r\n" + body
			case "form-field":
				body += "\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\nunfinished"
			}
			headers := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\n%sContent-Type: multipart/form-data; boundary=pause\r\nContent-Length: %d\r\n\r\n", endpoint, addr, auth, length)
			if _, err := io.WriteString(conn, headers+body); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(3 * time.Second)
			var wait HostTransfer
			for {
				ready := false
				if stage == "lease-header" {
					op, err := st.UploadOperation(security.HashToken(lease.OperationToken))
					ready = err == nil && op.State == "uploading"
				} else {
					current, err := st.TokenByID(token.ID)
					ready = err == nil && current.Uses == 1 && current.UploadedBytes == length
				}
				if stage == "between-parts" {
					_, err := os.Stat(filepath.Join(root, "first.txt"))
					ready = ready && err == nil
				}
				items := rt.HostTransfers()
				if ready && len(items) == 1 && items[0].FileName == "等待上传数据" {
					wait = items[0]
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("never observed stalled request: ready=%t items=%+v", ready, items)
				}
				time.Sleep(5 * time.Millisecond)
			}
			rt.BeginDrain()
			stopped := make(chan error, 1)
			go func() { stopped <- rt.Shutdown() }()
			if items := rt.HostTransfers(); len(items) != 1 || items[0] != wait {
				t.Fatalf("drain lost admitted request: %+v", items)
			}
			if rt.HostActive() != 1 || !wait.Cancellable || wait.Bytes != 0 || wait.Total >= 0 || !rt.HostCancel(wait.ID) || rt.HostCancel(wait.ID) {
				t.Fatalf("cannot interrupt admitted request during drain: %+v", wait)
			}
			// The client deliberately remains connected and sends no more bytes.
			select {
			case err := <-stopped:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(4 * time.Second):
				t.Fatal("shutdown stuck waiting for request data after host cancellation")
			}
			if err := <-served; err != nil {
				t.Fatal(err)
			}
			if rt.HostActive() != 0 || len(rt.HostTransfers()) != 0 || rt.HostCancel(wait.ID) {
				t.Fatal("stale permit after shutdown")
			}
			check, err := store.Open(db, 100)
			if err != nil {
				t.Fatal(err)
			}
			defer check.DB.Close()
			if stage == "lease-header" {
				op, err := check.UploadOperation(security.HashToken(lease.OperationToken))
				if err != nil || op.State != "cancelled" {
					t.Fatalf("missing durable cancellation: %+v, %v", op, err)
				}
			} else if current, err := check.TokenByID(token.ID); err != nil || current.Uses != 0 || current.UploadedBytes != 0 {
				t.Fatalf("quota not refunded: uses=%d bytes=%d err=%v", current.Uses, current.UploadedBytes, err)
			}
			if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
				t.Fatalf("rollback left files: %v, %v", files, err)
			}
		})
	}
}
