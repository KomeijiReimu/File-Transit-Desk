package main

import (
	"net/http"
	"strconv"

	"filetrans-backend/internal/server"
)

// ServeHTTP has already checked the control session and origin and holds
// dataMu.RLock. Parse the complete command before acquiring the host lock.
func (c *control) management(w http.ResponseWriter, r *http.Request, path string) bool {
	query := r.URL.Query()
	id := query.Get("managementId")
	if len(query["managementId"]) != 1 {
		id = ""
	}
	var result any
	var err error
	switch r.Method + " " + path {
	case "GET accounts":
		page := 1
		if query.Has("page") {
			page, err = strconv.Atoi(query.Get("page"))
			if err != nil || len(query["page"]) != 1 || page < 1 || page > 1000000 {
				reject(w, http.StatusBadRequest, "账号页码无效。")
				return true
			}
		}
		result, err = c.engine.DeskAccounts(id, page)
	case "POST account":
		var input server.DeskAccountChange
		if !parseBody(w, r, &input) {
			return true
		}
		err = c.engine.DeskAccount(id, input)
	case "GET activity":
		result, err = c.engine.DeskActivity(id)
	case "GET messages":
		var items []server.DeskMessage
		items, err = c.engine.DeskMessages(id)
		result = map[string]any{"items": items}
	case "POST message":
		var input struct {
			Body string `json:"body"`
		}
		if !parseBody(w, r, &input) {
			return true
		}
		err = c.engine.DeskSend(id, input.Body)
	case "GET links":
		var items []server.DeskLink
		items, err = c.engine.DeskLinks(id)
		result = map[string]any{"items": items}
	case "POST revoke":
		var input struct {
			ID int64 `json:"id"`
		}
		if !parseBody(w, r, &input) {
			return true
		}
		err = c.engine.DeskRevoke(id, input.ID)
	default:
		return false
	}
	if err != nil {
		reject(w, http.StatusConflict, err.Error())
	} else if r.Method == http.MethodPost {
		respond(w, http.StatusOK, map[string]bool{"ok": true})
	} else {
		respond(w, http.StatusOK, result)
	}
	return true
}
