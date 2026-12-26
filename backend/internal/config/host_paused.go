package config

import (
	"errors"
	"strings"

	"gopkg.in/yaml.v3"
)

func resourceItems(seqs ...*yaml.Node) map[string]*yaml.Node {
	items := make(map[string]*yaml.Node)
	for _, seq := range seqs {
		if seq == nil {
			continue
		}
		for _, item := range seq.Content {
			if id := nodeField(item, "id"); id != nil {
				items[strings.TrimSpace(id.Value)] = item
			}
		}
	}
	return items
}

// SetServicePaused transfers only the matching resource nodes between the two
// documents published by the existing host transaction. Neither a failed save
// nor a later reuse of a deleted ID may inherit a pending transfer.
func (p *HostProfile) SetServicePaused(next *Config, paused []Dir) error {
	if len(paused) == 0 && len(p.ServicePaused) == 0 {
		return nil
	}
	// Legacy service entries can have neither permission. They are not
	// valid host resources and would prevent the next desktop startup.
	if len(paused) != 0 && !validHostResources(paused) {
		return errors.New("无法暂停这项共享。请先编辑权限或将它移出共享列表。")
	}
	var active map[string]*yaml.Node
	if next.source != nil {
		storage := nodeField(next.source.document, "storage")
		active = resourceItems(nodeField(storage, "dirs"), nodeField(storage, "shares"))
	}
	keeping := make(map[string]*yaml.Node, len(paused))
	for _, d := range paused {
		item := p.pausedItems[d.ID]
		if item == nil {
			item = active[d.ID]
		}
		if item != nil {
			// Aliases cannot be moved independently of their owning document.
			if hasYAMLReference(item) {
				return errors.New("该共享项使用了 YAML 引用，请改为独立字段后再暂停。")
			}
			keeping[d.ID] = cloneNode(item)
		}
	}
	if next.source != nil && len(p.pausedItems) != 0 {
		// Config.Clone shares its immutable source. Do not mutate the source
		// of the running or rollback configuration.
		source := *next.source
		source.resuming = make(map[string]*yaml.Node)
		for _, d := range next.Resources() {
			if item := p.pausedItems[d.ID]; item != nil {
				source.resuming[d.ID] = item
			}
		}
		next.source = &source
	}
	p.ServicePaused, p.pausedItems = CloneDirs(paused), keeping
	return nil
}

// Iterate the typed destination, never the saved nodes: metadata cannot add
// a resource, restore a removed ACL, or override the current path/permissions.
func mergePausedItems(seq *yaml.Node, originals map[string]*yaml.Node) {
	if seq == nil || len(originals) == 0 {
		return
	}
	for i, item := range seq.Content {
		id := nodeField(item, "id")
		if id == nil {
			continue
		}
		if original := originals[id.Value]; original != nil {
			merged := mergeConfigNode(original, original, item)
			if nodeField(item, "account_access") == nil {
				removeNodeField(merged, "account_access")
			}
			seq.Content[i] = merged
		}
	}
}
