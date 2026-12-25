package server

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"

	"github.com/gofiber/fiber/v2"
	"github.com/valyala/fasthttp"
)

// fasthttp closes the body after writing it, including on send errors. Give
// the response its own file, not Fiber's cached SendFile reader: returning a
// reader to that pool keeps the old file open across requests and renames.
type downloadBody struct {
	io.LimitedReader
	io.Closer
}

func (b *downloadBody) WriteTo(w io.Writer) (int64, error) {
	// Expose the *io.LimitedReader over *os.File directly to TCP.ReadFrom
	// for sendfile/TransmitFile, bounded even if the file grows mid-response.
	return io.Copy(w, &b.LimitedReader)
}

func sendDownload(c *fiber.Ctx, path string, expected os.FileInfo) error {
	file, err := openDownloadFile(path)
	if err != nil {
		return downloadFileSafetyError(errDownloadFileChanged)
	}
	streaming := false
	defer func() {
		if !streaming {
			_ = file.Close()
		}
	}()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(expected, info) || expected.Size() != info.Size() || !expected.ModTime().Equal(info.ModTime()) {
		return downloadFileSafetyError(errDownloadFileChanged)
	}
	size := int(info.Size())
	if int64(size) != info.Size() {
		return fiber.ErrRequestEntityTooLarge
	}
	resp := c.Response()
	resp.Header.SetLastModified(info.ModTime())
	resp.Header.Set(fiber.HeaderAcceptRanges, "bytes")
	if !c.Context().IfModifiedSince(info.ModTime()) {
		resp.SetStatusCode(fiber.StatusNotModified)
		return nil
	}
	length := size
	if raw := c.Request().Header.Peek(fiber.HeaderRange); len(raw) != 0 {
		start, end, err := fasthttp.ParseByteRange(raw, size)
		if err != nil || end < start {
			resp.Header.Set(fiber.HeaderContentRange, fmt.Sprintf("bytes */%d", size))
			return c.Status(fiber.StatusRequestedRangeNotSatisfiable).SendString("Range Not Satisfiable")
		}
		if _, err := file.Seek(int64(start), io.SeekStart); err != nil {
			return downloadFileSafetyError(errDownloadFileChanged)
		}
		resp.Header.SetContentRange(start, end, size)
		resp.SetStatusCode(fiber.StatusPartialContent)
		length = end - start + 1
	}
	contentType := mime.TypeByExtension(filepath.Ext(path))
	if contentType == "" {
		var header [512]byte
		n, err := file.ReadAt(header[:], 0)
		if err != nil && err != io.EOF {
			return downloadFileSafetyError(errDownloadFileChanged)
		}
		contentType = http.DetectContentType(header[:n])
	}
	c.Attachment(path)
	resp.Header.SetContentType(contentType)
	if c.Context().IsHead() {
		resp.SkipBody = true
		resp.Header.SetContentLength(length)
		return nil
	}
	resp.SetBodyStream(&downloadBody{io.LimitedReader{R: file, N: int64(length)}, file}, length)
	streaming = true
	return nil
}
