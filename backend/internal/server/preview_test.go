package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/config"
)

func TestPreviewDocumentRechecksActiveMember(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	member, err := rt.store.AccountByUsername("member")
	if err != nil {
		t.Fatal(err)
	}
	var data bytes.Buffer
	z := zip.NewWriter(&data)
	for part, body := range map[string]string{
		"[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		"_rels/.rels":         `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		"word/document.xml":   `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>已确认行程</w:t></w:r></w:p></w:body></w:document>`,
	} {
		w, err := z.Create(part)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir.Path, "plan.docx"), data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	url := "/api/files/preview?dirId=default&kind=document&path=plan.docx&resourceVersion=" + resourceVersion(resourceAuthorizationFingerprint(dir))
	cookie := &http.Cookie{Name: "sid", Value: "member"}
	_, raw := visitorRequest(t, rt, "GET", url, "", cookie, 200)
	if !strings.Contains(raw, `"text":"已确认行程"`) {
		t.Fatal("missing document content")
	}
	rt.server.beforeDownloadFinalValidation = func() {
		status := "disabled"
		if _, err := rt.store.UpdateAccount(member.ID, nil, &status, "", nil); err != nil {
			t.Error(err)
		}
	}
	_, raw = visitorRequest(t, rt, "GET", url, "", cookie, 401)
	if strings.Contains(raw, "已确认行程") {
		t.Fatal("disabled member received a document")
	}
}

func previewPhoto(t *testing.T, dir config.Dir) string {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 640, 400))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir.Path, "sample.png"), buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return "/api/files/preview?dirId=default&kind=thumbnail&path=sample.png&resourceVersion=" + resourceVersion(resourceAuthorizationFingerprint(dir))
}

func TestPreviewVisitorThumbnail(t *testing.T) {
	rt := visitorRuntime(t, testConfig(t.TempDir()), "")
	dir, _ := rt.server.cfg().Dir("default")
	url := previewPhoto(t, dir)
	visitorRequest(t, rt, "GET", url, "", nil, 401)
	cookie, binding := visitTestSession(t, rt, "")
	visitorRequest(t, rt, "GET", url, "", cookie, 409, func(req *http.Request) { req.Header.Set(sessionBindingHeader, "other") })
	visitorRequest(t, rt, "GET", url+"stale", "", cookie, 409)
	resp, raw := visitorRequest(t, rt, "GET", url, "", cookie, 200, func(req *http.Request) { req.Header.Set(sessionBindingHeader, binding) })
	var got struct {
		JPEG []byte `json:"jpeg"`
	}
	if resp.Header.Get("Cache-Control") != "no-store" || resp.Header.Get("X-Content-Type-Options") != "nosniff" || json.Unmarshal([]byte(raw), &got) != nil {
		t.Fatal("missing private derived response")
	}
	img, err := jpeg.Decode(bytes.NewReader(got.JPEG))
	if err != nil || img.Bounds().Dx() != 192 || img.Bounds().Dy() != 120 || len(got.JPEG) > 64<<10 {
		t.Fatalf("invalid thumbnail: %v", err)
	}
	var count int
	if err := rt.store.DB.QueryRow("SELECT count(*) FROM download_leases").Scan(&count); err != nil || count != 0 {
		t.Fatal("preview should not issue a lease", err)
	}
}

func TestPreviewChecksAccountPermissionBeforeAndAfterDecode(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	url := previewPhoto(t, dir)
	member := &http.Cookie{Name: "sid", Value: "member"}
	admin := &http.Cookie{Name: "sid", Value: "admin"}
	visitorRequest(t, rt, "GET", url, "", &http.Cookie{Name: "sid", Value: "other"}, 404)
	visitorRequest(t, rt, "GET", url, "", member, 200)
	visitorRequest(t, rt, "GET", url, "", admin, 200)
	s := rt.server
	s.beforeDownloadFinalValidation = func() {
		next := s.cfg().Clone()
		next.Storage.Dirs[0].AllowDownload = false
		s.replaceConfig(next)
	}
	visitorRequest(t, rt, "GET", url, "", member, 403)
	for _, cookie := range []*http.Cookie{member, admin} {
		visitorRequest(t, rt, "GET", url, "", cookie, 403)
		visitorRequest(t, rt, "GET", "/api/files/preview?dirId=default&kind=document&path=sample.docx", "", cookie, 403)
	}
}

func TestPreviewRejectsChangedImageAndBusyDecoder(t *testing.T) {
	rt, dir := accountFilesRuntime(t)
	url := previewPhoto(t, dir)
	cookie := &http.Cookie{Name: "sid", Value: "member"}
	slots := rt.server.previewSlots
	for len(slots) < cap(slots) {
		slots <- struct{}{}
	}
	visitorRequest(t, rt, "GET", url, "", cookie, 429)
	for len(slots) > 0 {
		<-slots
	}
	rt.server.beforeDownloadFinalValidation = func() {
		if err := os.WriteFile(filepath.Join(dir.Path, "sample.png"), []byte("changed"), 0600); err != nil {
			t.Error(err)
		}
	}
	visitorRequest(t, rt, "GET", url, "", cookie, 409)
	visitorRequest(t, rt, "GET", url, "", cookie, 415)
	if len(slots) != 0 {
		t.Fatal("preview capacity not returned")
	}
}
