package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"

	"filetrans-backend/internal/config"
	"filetrans-backend/internal/host"
)

var validDropID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var errDrop = errors.New("无法确认拖入的文件夹，请重新拖入或手动选择。")

const (
	dropPairWindow = 3 * time.Second
	dropLifetime   = 5 * time.Minute
	maxDropPairs   = 8
	maxDropIDs     = 1024
)

type dropID string

// Omission is a manual pick/save. A malformed, duplicate or null field must
// never silently turn a drop request into a manual one.
func (id *dropID) UnmarshalJSON(raw []byte) error {
	var value string
	if *id != "" || json.Unmarshal(raw, &value) != nil || !validDropID.MatchString(value) {
		return errDrop
	}
	*id = dropID(value)
	return nil
}

type folderIdentity struct {
	volume         uint32
	index, created uint64
}

// Only Windows WebView2 creates these. The inspector returns a short-lived
// guard against renames; no handles are kept while the editor is open.
type dropDocument struct {
	inspect func(string) (folderIdentity, func(), bool)
	entries map[dropID]*folderDrop
}

type dropPhase byte

const (
	dropPairing dropPhase = iota
	dropClaimed
	dropInspecting
	dropAccepted
)

type folderDrop struct {
	ready              chan struct{}
	offered, requested bool
	phase              dropPhase
	expires            time.Time
	path               string
	identity           folderIdentity
}

// The HTTP request and the STA notification can arrive in either order.
// Keep a bounded replay tombstone (nil) even for timed-out/consumed IDs.
func (c *control) dropLocked(page *dropDocument, id dropID) *folderDrop {
	if page == nil || c.dropPage != page || c.keyHash != "" || c.sessionHash == "" || !time.Now().Before(c.sessionExpires) || !validDropID.MatchString(string(id)) {
		return nil
	}
	now := time.Now()
	if entry, found := page.entries[id]; found {
		if entry == nil || entry.phase != dropPairing || !now.Before(entry.expires) {
			return nil
		}
		return entry
	}
	if len(page.entries) >= maxDropIDs {
		return nil
	}
	// Keep only a few unmatched pairs with paths/channels. Cancelled IDs
	// keep their replay protection without occupying a pairing slot.
	pairs := 0
	for key, old := range page.entries {
		if old == nil {
			continue
		}
		if !now.Before(old.expires) {
			page.entries[key] = nil
		} else if old.phase == dropPairing {
			pairs++
		}
	}
	entries := page.entries
	time.AfterFunc(dropLifetime, func() {
		c.mu.Lock()
		delete(entries, id)
		c.mu.Unlock()
	})
	if pairs >= maxDropPairs {
		entries[id] = nil
		return nil
	}
	entry := &folderDrop{ready: make(chan struct{}), expires: now.Add(dropPairWindow)}
	entries[id] = entry
	return entry
}

func (c *control) offerDrop(page *dropDocument, id dropID, path string) {
	c.mu.Lock()
	entry := c.dropLocked(page, id)
	if entry == nil || entry.offered || c.dropChecking {
		c.mu.Unlock()
		return
	}
	entry.offered, c.dropChecking = true, true
	c.mu.Unlock()
	// Never inspect a drive on the STA. At most one outstanding inspection
	// per desk, even if a device stalls and the HTTP request has gone away.
	go func() {
		identity, release, ok := page.inspect(path)
		if ok {
			release()
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.dropChecking = false
		if ok && c.dropPage == page && page.entries[id] == entry && time.Now().Before(entry.expires) {
			entry.identity, entry.path = identity, path
		}
		close(entry.ready)
	}()
}

func (c *control) pickDrop(r *http.Request, id dropID) string {
	c.mu.Lock()
	page := c.dropPage
	entry := c.dropLocked(page, id)
	if entry == nil || entry.requested || !c.authorizedLocked(r.Header.Get("Authorization")) {
		c.mu.Unlock()
		return ""
	}
	entry.requested = true
	c.mu.Unlock()
	timer := time.NewTimer(1500 * time.Millisecond)
	defer timer.Stop()
	var ready bool
	select {
	case <-entry.ready:
		ready = true
	case <-r.Context().Done():
	case <-timer.C:
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.dropPage != page || page.entries[id] != entry {
		return ""
	}
	if !ready || entry.path == "" || r.Context().Err() != nil || !time.Now().Before(entry.expires) || !c.authorizedLocked(r.Header.Get("Authorization")) {
		page.entries[id] = nil
		return ""
	}
	// The page has one editor. A successful new pick supersedes the old
	// selection, including its right to retry a still-running save.
	for key, previous := range page.entries {
		if previous != nil && previous.phase != dropPairing {
			page.entries[key] = nil
		}
	}
	entry.phase = dropClaimed
	entry.expires = entry.expires.Add(dropLifetime - dropPairWindow)
	return entry.path
}

func (c *control) saveDrop(r *http.Request, id dropID, settings host.Settings) ([]host.ResourceAddition, error) {
	finish, err := c.acceptDrop(r, id, settings.Resources)
	if err != nil {
		return nil, err
	}
	var retry bool
	defer func() { finish(retry) }()
	// A failed service restart can report an error after settings were saved.
	// Only an unchanged profile permits another attempt in the same editor.
	before, readErr := c.engine.Profile(settings.Mode)
	added, err := c.engine.ApplyWithAdditions(settings)
	if err != nil && readErr == nil {
		after, checkErr := c.engine.Profile(settings.Mode)
		retry = checkErr == nil && before.Revision == after.Revision
	}
	return added, err
}

func (c *control) acceptDrop(r *http.Request, id dropID, resources []config.Dir) (finish func(retry bool), err error) {
	var path string
	for _, resource := range resources {
		if resource.ID == "" {
			if path != "" || resource.Type != config.ResourceDirectory || resource.Disabled || resource.Path == "" {
				return nil, errDrop
			}
			path = resource.Path
		}
	}
	c.mu.Lock()
	page := c.dropPage
	if page == nil {
		c.mu.Unlock()
		return nil, errDrop
	}
	entry := page.entries[id]
	valid := func() bool {
		return c.dropPage == page && page.entries[id] == entry && time.Now().Before(entry.expires) &&
			r.Context().Err() == nil && c.authorizedLocked(r.Header.Get("Authorization"))
	}
	if entry == nil || entry.phase != dropClaimed || entry.path != path || !valid() {
		c.mu.Unlock()
		return nil, errDrop
	}
	entry.phase = dropInspecting
	c.mu.Unlock()
	identity, release, ok := page.inspect(path)
	c.mu.Lock()
	if !valid() || !ok || identity != entry.identity {
		entry.phase = dropClaimed
		c.mu.Unlock()
		if ok {
			release()
		}
		return nil, errDrop
	}
	// Linearization point: validation and consumption share the lock with
	// retirement. Retirement first rejects the save; afterwards it cannot
	// revoke this user command, only prevent a retry. Never hold mu over I/O.
	entry.phase = dropAccepted
	c.mu.Unlock()
	return func(retry bool) {
		release()
		c.mu.Lock()
		defer c.mu.Unlock()
		if page.entries[id] != entry {
			return
		}
		if retry && valid() {
			entry.phase = dropClaimed
		} else {
			page.entries[id] = nil
		}
	}, nil
}
