package server

import (
	"net/http"
	"testing"

	"filetrans-backend/internal/config"
)

func TestFilePickerEmptyDirectoryReturnsArray(t *testing.T) {
	app, _ := newResourcePolicyTestApp(t, []config.FilePickerRoot{{ID: "empty", Path: t.TempDir(), AllowSelectDirs: true}}, nil, "")
	status, payload := requestResourceChange(t, app, http.MethodGet, "/api/config/file-picker/list?rootId=empty", "")
	items, ok := payload["items"].([]any)
	if status != http.StatusOK || !ok || len(items) != 0 || payload["hasMore"] != false || payload["totalKnown"] != true || payload["total"] != float64(0) {
		t.Fatalf("expected an empty list with known total 0, got status=%d payload=%+v", status, payload)
	}
}
