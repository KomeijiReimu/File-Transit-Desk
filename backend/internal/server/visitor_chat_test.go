package server

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"filetrans-backend/internal/store"
)

func TestVisitorChatRequiresFreshMemoryStore(t *testing.T) {
	for _, tc := range []struct {
		name string
		path string
		seed bool
	}{
		{"persistent", filepath.Join(t.TempDir(), "service.db"), false},
		{"previous_history", ":memory:", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, err := store.Open(tc.path, 100)
			if err != nil {
				t.Fatal(err)
			}
			defer st.DB.Close()
			if tc.seed {
				if _, _, err := st.CreateChatMessage(store.ChatCreateInput{AuthorKey: "account:1", AuthorTag: "user", AuthorRole: "user", Body: "private"}); err != nil {
					t.Fatal(err)
				}
			}
			for _, enabled := range []bool{false, true} {
				opts := Options{DevFrontendPort: 5173, Visitor: &VisitorPolicy{Address: visitorTestAddress, Chat: enabled}}
				if rt, err := NewRuntimeWithOptions(testConfig(t.TempDir()), st, "", opts); err == nil {
					rt.Shutdown()
					t.Fatal("visitor runtime accepted an unsafe store")
				}
			}
		})
	}
}

func TestVisitorChatOptInAndRestart(t *testing.T) {
	cfg := testConfig(t.TempDir())
	off := visitorRuntime(t, cfg, "")
	cookie, _ := visitTestSession(t, off, "")
	visitorRequest(t, off, "GET", "/api/chat/changes?generation=1", "", cookie, 404)
	visitorRequest(t, off, "POST", "/api/chat/messages", `{"body":"disabled"}`, cookie, 404)
	if _, err := off.DeskMessages(); err == nil || off.DeskSend("disabled") == nil {
		t.Fatal("desk chat available before opt-in")
	}
	policy := VisitorPolicy{Chat: true}
	before := cfg.Chat
	on := visitorRuntimeWithPolicy(t, cfg, policy)
	if cfg.Chat != before || on.server.cfg().Chat.MaxMessages > 500 || on.server.cfg().Chat.RetentionDays > 1 {
		t.Fatal("visitor history is unbounded or changed the host profile")
	}
	cookie, _ = visitTestSession(t, on, "")
	visitorRequest(t, on, "GET", "/api/chat/capabilities", "", nil, 401)
	visitorRequest(t, on, "GET", "/api/chat/capabilities", "", cookie, 200)
	visitorRequest(t, on, "GET", "/api/admin/chat/messages", "", cookie, 404)
	visitorRequest(t, on, "GET", "/api/admin/users", "", cookie, 404)
	visitorRequest(t, on, "POST", "/api/auth/account-login", "{}", cookie, 404)
	visitorRequest(t, on, "POST", "/api/chat/messages", `{"body":"before restart"}`, cookie, 201)
	if err := on.Shutdown(); err != nil {
		t.Fatal(err)
	}
	restarted := visitorRuntimeWithPolicy(t, cfg, policy)
	visitorRequest(t, restarted, "GET", "/api/chat/messages", "", cookie, 401)
	if items, err := restarted.DeskMessages(); err != nil || len(items) != 0 {
		t.Fatalf("history survived restart: %v, %v", items, err)
	}
}

func TestVisitorChatPrivacyAndSessionOwnership(t *testing.T) {
	cfg := testConfig(t.TempDir())
	cfg.Chat.SessionMessagesPerMinute = 1
	rt := visitorRuntimeWithPolicy(t, cfg, VisitorPolicy{Chat: true})
	a, aBinding := visitTestSession(t, rt, "")
	b, bBinding := visitTestSession(t, rt, "")
	const path = "/api/chat/messages"
	const first = `{"body":"first"}`
	visitorRequest(t, rt, "POST", path, first, nil, 401)
	visitorRequest(t, rt, "POST", path, first, a, 409, func(req *http.Request) { req.Header.Set(sessionBindingHeader, bBinding) })
	_, posted := visitorRequest(t, rt, "POST", path, first, a, 201, func(req *http.Request) { req.Header.Set(sessionBindingHeader, aBinding) })
	visitorRequest(t, rt, "POST", path, first, a, 429)
	visitorRequest(t, rt, "POST", path, `{"body":"second"}`, b, 201)
	if err := rt.DeskSend("hello"); err != nil {
		t.Fatal(err)
	}
	desk, err := rt.DeskMessages()
	if err != nil || len(desk) != 3 || desk[0].Mine || desk[0].Author != "访客" || desk[1].Author != "访客" || !desk[2].Mine || desk[2].Author != "共享方" {
		t.Fatalf("unexpected desk view: %+v (%v)", desk, err)
	}
	_, history := visitorRequest(t, rt, "GET", path, "", b, 200)
	var page chatMessagesResponse[chatMessageDTO]
	if json.Unmarshal([]byte(history), &page) != nil || len(page.Messages) != 3 || page.Messages[0].IsMine || page.Messages[0].CanWithdraw ||
		!page.Messages[1].IsMine || !page.Messages[1].CanWithdraw || page.Messages[2].Role != "admin" || page.Messages[2].CanWithdraw {
		t.Fatalf("unexpected chat ownership: %s", history)
	}
	visitorRequest(t, rt, "POST", path+"/1/withdraw", "", b, 403)
	visitorRequest(t, rt, "POST", path+"/3/withdraw", "", a, 403)
	_, withdrawn := visitorRequest(t, rt, "POST", path+"/1/withdraw", "", a, 200)
	_, changes := visitorRequest(t, rt, "GET", "/api/chat/changes?generation=1", "", b, 200)
	if strings.Contains(changes, "first") || !strings.Contains(changes, `"status":"withdrawn"`) {
		t.Fatalf("withdrawn body visible: %s", changes)
	}
	for _, view := range []string{history, changes} {
		if !strings.Contains(view, `"authorTag":"共享方"`) || !strings.Contains(view, `"authorTag":"访客"`) {
			t.Fatalf("incorrect anonymous labels: %s", view)
		}
	}
	for _, view := range []string{posted, history, changes, withdrawn} {
		if strings.Count(view, `"sourceIP":""`) != strings.Count(view, `"authorTag":`) || !strings.Contains(view, `"authorTag":"访客"`) {
			t.Fatalf("source address not masked: %s", view)
		}
		for _, sensitive := range []string{"authorKey", "访客-", deskChatAuthor, deskIP, a.Value, b.Value, aBinding, bBinding} {
			if strings.Contains(view, sensitive) {
				t.Fatal("chat metadata leaked a principal or address")
			}
		}
	}
}
