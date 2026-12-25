package server

import (
	"database/sql"
	"errors"
	"log"

	"github.com/gofiber/fiber/v2"
)

func (s *Server) activeTransfers(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"transfers": s.transfers.list()})
}

func (s *Server) cancelTransfer(c *fiber.Ctx) error {
	if s.cancelActiveTransfer(c.Params("id")) {
		return c.JSON(fiber.Map{"ok": true})
	}
	return fiber.NewError(fiber.StatusConflict, "无法从此处取消该传输，或传输已结束。")
}

func (s *Server) cancelActiveTransfer(id string) bool {
	s.transferGateMu.Lock()
	defer s.transferGateMu.Unlock()
	if leaseID := s.transfers.cancelableUploadLease(id); leaseID != 0 {
		if err := s.store.CancelUploadOperation(leaseID); err == nil {
			s.transfers.cancelUploadLease(leaseID)
			return true
		} else if !errors.Is(err, sql.ErrNoRows) {
			// The registry gate still lets an administrator stop I/O if the
			// database is unavailable. No subsequent publication can pass it.
			log.Printf("[ERROR] upload lease #%d: cannot persist cancellation: %v", leaseID, err)
		}
	}
	return s.transfers.cancel(id)
}
