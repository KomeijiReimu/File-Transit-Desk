package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filetrans-backend/internal/store"
)

func TestUploadPublicationAvoidsStagingNames(t *testing.T) {
	if got := uploadCandidateName(".upload-legacy.tmp", 0); got != "upload-legacy.tmp" {
		t.Fatalf("old lease produced reserved candidate %q", got)
	}
	root := t.TempDir()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"), 100)
	if err != nil {
		t.Fatal(err)
	}
	defer st.DB.Close()
	app := New(testConfig(root), st)
	if err := st.CreateSession("user-sid", time.Now().Add(time.Hour), "user", ""); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, content, want string
		raw                 bool
	}{
		{".upload-user.tmp", "multipart", "upload-user.tmp", false},
		{".upload-user.tmp", "raw", "upload-user-1.tmp", true},
		{".upload.tmp", "original", ".upload.tmp", true},
		{".upload.tmp", "collision", "upload-1.tmp", false},
		{".upload.tmp", "again", "upload-2.tmp", true},
	} {
		var req *http.Request
		if tc.raw {
			lease := createTestUploadLease(t, app, tc.name, int64(len(tc.content)))
			req = httptest.NewRequest(http.MethodPost, lease.RawUploadURL, strings.NewReader(tc.content))
			req.Header.Set("Authorization", "Bearer "+lease.Lease)
		} else {
			body, contentType := multipartUploadBody(t, tc.name, []byte(tc.content))
			req = httptest.NewRequest(http.MethodPost, "/api/files/upload", body)
			req.Header.Set("Content-Type", contentType)
			req.AddCookie(&http.Cookie{Name: "sid", Value: "user-sid"})
		}
		resp, err := app.Test(req, -1)
		if err != nil {
			t.Fatal(err)
		}
		var result uploadResponse
		decodeJSON(t, resp, &result)
		if resp.StatusCode != http.StatusOK || len(result.Files) != 1 || result.Files[0].Name != tc.want {
			t.Fatalf("publish %q (raw=%v): status=%d result=%+v, want %q", tc.name, tc.raw, resp.StatusCode, result, tc.want)
		}
		if data, err := os.ReadFile(filepath.Join(root, tc.want)); err != nil || string(data) != tc.content {
			t.Fatalf("read published %q: %q, %v", tc.want, data, err)
		}
	}
	assertNoUploadTempFiles(t, root)
}
