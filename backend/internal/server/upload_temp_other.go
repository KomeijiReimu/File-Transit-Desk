//go:build !linux && !windows && !darwin

package server

import "os"

// Without a stable birth stamp an inode may refer to an unrelated file
// after restart. Keep only synchronous cleanup on these platforms.
func uploadFileIdentity(*os.File) string        { return "" }
func lockUploadGuard(*os.File) bool             { return false }
func uploadChangeStamp(*os.File) int64          { return 0 }
func (publishedUpload) removeIfUnchanged() bool { return false }
