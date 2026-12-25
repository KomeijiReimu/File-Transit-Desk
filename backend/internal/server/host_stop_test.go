package server

import (
	"errors"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/security"

	"github.com/gofiber/fiber/v2"
)

func TestHostStopUploadGate(t *testing.T) {
	for _, stage := range []string{"before-permit", "before-redemption", "before-register", "before-commit", "published"} {
		t.Run(stage, func(t *testing.T) {
			s, app, st, root, _ := newTransferGateTestServer(t)
			if err := st.CreateSession("user-sid", time.Now().Add(time.Hour), "user", ""); err != nil {
				t.Fatal(err)
			}
			lease := createTestUploadLease(t, app, "pending.txt", 5)
			r := newRuntime(st)
			defer r.cancel()
			s.runtime, r.server = r, s
			host := fiber.New(fiber.Config{StreamRequestBody: true})
			host.Use(r.requestAdmission)
			var stopErr error
			force := func() { stopErr = r.InterruptHostUploads() }
			wantState, wantName := "ready", ""
			switch stage {
			case "before-permit", "before-redemption":
				host.Post(lease.RawUploadURL, func(c *fiber.Ctx) error {
					if stage == "before-permit" {
						force()
					}
					id, err := s.acquireUploadPermit(c, "", "", "session", "user-sid")
					if id != "" {
						defer s.transfers.releaseUploadPermit(id)
					}
					if stage == "before-redemption" && err == nil {
						force()
						_, err = s.startUploadLease(security.HashToken(lease.Lease), id)
					}
					if !errors.Is(err, fiber.ErrServiceUnavailable) {
						t.Errorf("force stop did not fence %s: %v", stage, err)
					}
					return err
				})
			case "before-register", "before-commit":
				wantState = "cancelled"
				if stage == "before-register" {
					s.beforeUploadTransferRegister = force
				} else {
					s.beforeUploadFinalCommit = force
				}
				host.Post(lease.RawUploadURL, s.uploadRawByLease)
			case "published":
				wantState, wantName = "completed", "pending.txt"
				host.Post(lease.RawUploadURL, func(c *fiber.Ctx) error {
					err := s.uploadRawByLease(c)
					force()
					return err
				})
			}
			req := httptest.NewRequest("POST", lease.RawUploadURL, strings.NewReader("hello"))
			req.Header.Set("Authorization", "Bearer "+lease.Lease)
			// Cancellation can tear down the test transport. The persisted receipt
			// and filesystem, not an HTTP response, establish the actual outcome.
			if resp, _ := host.Test(req, 3000); resp != nil {
				_ = resp.Body.Close()
			}
			if !r.draining.Load() || stopErr != nil || r.HostActive() != 0 {
				t.Fatalf("stop failed: draining=%t error=%v active=%d", r.draining.Load(), stopErr, r.HostActive())
			}
			checkOperation(t, app, lease.OperationToken, wantState, wantName, false)
			files, err := os.ReadDir(root)
			if err != nil || (wantName == "" && len(files) != 0) || (wantName != "" && (len(files) != 1 || files[0].Name() != wantName)) {
				t.Fatalf("unexpected publication: files=%v err=%v", files, err)
			}
		})
	}
}
