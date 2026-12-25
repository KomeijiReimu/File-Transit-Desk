package server

import (
	"bytes"
	"fmt"
	"io"
	"mime/multipart"

	"github.com/gofiber/fiber/v2"
)

// NextPart can return bare io.EOF both for the closing delimiter and for
// truncated MIME headers. Treat transport EOF as unexpected, except for a
// valid closing delimiter without its optional final newline. A delimited
// closing line ending in LF is recognized by multipart before transport EOF.
type leaseMultipartStream struct {
	io.Reader
	remaining int64
	closing   []byte
	lastLine  []byte
}

func (r *leaseMultipartStream) Read(buf []byte) (int, error) {
	n, err := r.Reader.Read(buf)
	r.remaining -= int64(n)
	tail := buf[:n]
	if i := bytes.LastIndexByte(tail, '\n'); i >= 0 {
		r.lastLine = r.lastLine[:0]
		tail = tail[i+1:]
	}
	// Keep at most a boundary line, never the body of a long binary part.
	if len(r.lastLine) <= len(r.closing) {
		r.lastLine = append(r.lastLine, tail[:min(len(tail), len(r.closing)+1-len(r.lastLine))]...)
	}
	if err == io.EOF && !bytes.Equal(bytes.TrimRight(r.lastLine, " \t"), r.closing) {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

func (s *Server) readUploadField(part *multipart.Part, total *int64) ([]byte, error) {
	value, err := io.ReadAll(io.LimitReader(part, 4097))
	if err != nil {
		return nil, fiber.NewError(fiber.StatusBadRequest, "上传请求读取失败，请重试。")
	}
	if len(value) > 4096 {
		return nil, fiber.NewError(fiber.StatusRequestEntityTooLarge, "上传表单字段过大。")
	}
	*total += int64(len(value))
	if *total > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return nil, fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单次上传总量不能超过 %d MB", s.cfg().Storage.UploadMaxMB))
	}
	return value, nil
}

func (s *Server) validateLeaseMultipartTail(reader *multipart.Reader, total int64) error {
	if total > mbToBytes(s.cfg().Storage.UploadMaxMB) {
		return fiber.NewError(fiber.StatusRequestEntityTooLarge, fmt.Sprintf("单次上传总量不能超过 %d MB", s.cfg().Storage.UploadMaxMB))
	}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "上传请求读取失败，请重试。")
		}
		if part.FileName() != "" {
			return fiber.NewError(fiber.StatusRequestEntityTooLarge, "每张上传票据只能上传一个文件。")
		}
		if _, err := s.readUploadField(part, &total); err != nil {
			return err
		}
	}
}
