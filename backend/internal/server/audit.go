package server

import (
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"filetrans-backend/internal/store"

	"github.com/gofiber/fiber/v2"
)

type auditDTO struct {
	ID          int64     `json:"id"`
	Action      string    `json:"action"`
	ActionLabel string    `json:"actionLabel"`
	Status      string    `json:"status"`
	Success     bool      `json:"success"`
	IP          string    `json:"ip"`
	Detail      string    `json:"detail"`
	CreatedAt   time.Time `json:"createdAt"`
}

func auditDTOFromStore(log store.AuditLog) auditDTO {
	status := "ok"
	success := !store.IsAuditFailureAction(log.Action)
	if !success {
		status = "failed"
	}
	return auditDTO{ID: log.ID, Action: log.Action, ActionLabel: actionLabel(log.Action), Status: status, Success: success, IP: log.IP, Detail: log.Detail, CreatedAt: log.CreatedAt}
}

type auditPageDTO struct {
	Logs       []auditDTO `json:"logs"`
	Page       int        `json:"page"`
	PageSize   int        `json:"pageSize"`
	Total      int        `json:"total"`
	TotalPages int        `json:"totalPages"`
}

func (s *Server) auditLogs(c *fiber.Ctx) error {
	keyword := strings.TrimSpace(c.Query("keyword"))
	status := strings.ToLower(strings.TrimSpace(c.Query("status", "all")))
	if utf8.RuneCountInString(keyword) > 200 || status != "all" && status != "ok" && status != "failed" {
		return newCodedAPIError(fiber.StatusBadRequest, "audit_filter_invalid", "审计筛选参数无效。")
	}
	filter := store.AuditLogFilter{Keyword: keyword, Status: status}
	if c.Query("page") != "" || c.Query("pageSize") != "" {
		pageValue, err := strconv.ParseInt(c.Query("page", "1"), 10, 64)
		if err != nil || pageValue < 1 {
			return newCodedAPIError(fiber.StatusBadRequest, "audit_page_out_of_range", "审计页码超出允许范围。")
		}
		pageSize, err := strconv.Atoi(c.Query("pageSize", "50"))
		if err != nil || pageSize < 1 {
			pageSize = 50
		}
		if pageSize > 200 {
			pageSize = 200
		}
		maxInt := int64(^uint(0) >> 1)
		if pageValue-1 > maxInt/int64(pageSize) {
			return newCodedAPIError(fiber.StatusBadRequest, "audit_page_out_of_range", "审计页码超出允许范围。")
		}
		offset := (pageValue - 1) * int64(pageSize)
		page := int(pageValue)
		logs, total, err := s.store.AuditLogsPageFiltered(pageSize, int(offset), filter)
		if err != nil {
			return err
		}
		out := make([]auditDTO, 0, len(logs))
		for _, l := range logs {
			out = append(out, auditDTOFromStore(l))
		}
		totalPages := 0
		if total > 0 {
			totalPages = (total-1)/pageSize + 1
		}
		return c.JSON(auditPageDTO{Logs: out, Page: page, PageSize: pageSize, Total: total, TotalPages: totalPages})
	}
	limit, err := strconv.Atoi(c.Query("limit", "100"))
	if err != nil || limit < 1 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	logs, _, err := s.store.AuditLogsPageFiltered(limit, 0, filter)
	if err != nil {
		return err
	}
	out := make([]auditDTO, 0, len(logs))
	for _, l := range logs {
		out = append(out, auditDTOFromStore(l))
	}
	return c.JSON(out)
}

// Web、桌面和移动端共用同一份只读动作名，避免轮询时为每条记录重复分配。
var auditActionLabels = map[string]string{
	"account_register":                      "账号注册",
	"account_create":                        "创建账号",
	"account_update":                        "更新账号",
	"account_delete":                        "删除账号",
	"account_password_change":               "自行修改密码",
	"account_password_reset":                "重置账号密码",
	"config_accounts_update":                "修改账号策略",
	"file_list":                             "文件列表",
	"dirs":                                  "查看目录",
	"download":                              "文件下载",
	"upload":                                "文件上传",
	"login_success":                         "登录成功",
	"session_subject_changed":               "登录身份已变化",
	"login_failed":                          "登录失败",
	"login_rate_limited":                    "登录限速",
	"logout":                                "退出登录",
	"unauthorized":                          "未认证访问",
	"forbidden":                             "权限不足",
	"illegal_access":                        "非法访问",
	"token_create":                          "创建分享链接",
	"token_revoke":                          "撤销分享链接",
	"token_delete":                          "删除分享链接",
	"token_use":                             "使用分享链接",
	"token_denied":                          "分享访问被拒绝",
	"csrf_denied":                           "跨站请求拦截",
	"token_download_failed":                 "通过分享链接下载失败",
	"token_upload_failed":                   "通过分享链接上传失败",
	"token_upload_denied":                   "分享上传被拒绝",
	"download_lease_create":                 "准备下载",
	"public_download_lease_create":          "通过分享链接准备下载",
	"download_lease_use":                    "使用下载授权",
	"download_lease_file_changed":           "待下载的文件已变化",
	"download_lease_resource_changed":       "下载位置或权限已变化",
	"upload_lease_create":                   "准备上传",
	"upload_lease_use":                      "使用上传授权",
	"upload_lease_failed":                   "上传授权失败",
	"upload_lease_resource_changed":         "上传位置或权限已变化",
	"upload_temp_cleanup":                   "清理上传临时文件",
	"upload_temp_cleanup_failed":            "上传临时文件清理失败",
	"config_view":                           "查看配置",
	"config_resource_create":                "新增共享资源",
	"config_resource_update":                "修改共享资源",
	"config_resource_delete":                "删除共享资源",
	"config_resource_published_sync_failed": "资源配置发布同步失败",
	"config_upload_policy_update":           "修改上传策略",
	"file_picker_select":                    "选择服务端路径",
	"file_picker_denied":                    "文件选择被拒绝",
	"chat_withdraw":                         "撤回聊天消息",
	"chat_delete":                           "删除聊天消息",
	"chat_batch_delete":                     "批量删除聊天消息",
	"chat_clear":                            "清空聊天消息",
	"chat_withdraw_failed":                  "撤回聊天消息失败",
	"chat_delete_failed":                    "删除聊天消息失败",
	"chat_batch_delete_failed":              "批量删除聊天消息失败",
	"chat_clear_failed":                     "清空聊天消息失败",
}

func actionLabel(action string) string {
	if label, ok := auditActionLabels[action]; ok {
		return label
	}
	return action
}

func displayPath(path string) string {
	if strings.TrimSpace(path) == "" {
		return "/"
	}
	return path
}
