package config

import (
	"path/filepath"
	"slices"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestStoragePausedResourcePaths(t *testing.T) {
	base := t.TempDir()
	type visitor struct {
		Resources []Dir
		Paused    []Dir
	}
	type profile struct {
		Resources     []Dir
		ServicePaused []Dir `yaml:"service_paused"`
		Visitor       visitor
	}
	makeProfile := func(root string) profile {
		return profile{
			Resources: []Dir{{ID: "legacy", Path: filepath.Join(root, "inbox"), AllowUpload: true}},
			ServicePaused: []Dir{
				{ID: "service", Path: filepath.Join(root, "server-inbox", "saved"), AllowUpload: true},
				{ID: "external", Path: filepath.Join(base, "external"), AllowDownload: true},
			},
			Visitor: visitor{
				Resources: []Dir{{ID: "active", Path: filepath.Join(root, "desk-inbox"), AllowUpload: true}},
				Paused:    []Dir{{ID: "draft", Path: filepath.Join(root, "outbox", "copy", "draft.txt"), Type: ResourceFile, AllowDownload: true}},
			},
		}
	}
	previous := filepath.Join(base, "original")
	var doc yaml.Node
	if err := doc.Encode(makeProfile(previous)); err != nil {
		t.Fatal(err)
	}
	for i, next := range []string{filepath.Join(base, "portable"), filepath.Join(base, "moved")} {
		data, err := relocateDocument(&doc, previous, next, i != 0, false)
		if err != nil {
			t.Fatal(err)
		}
		var got profile
		if err := yaml.Unmarshal(data, &got); err != nil {
			t.Fatal(err)
		}
		want := makeProfile(next)
		if !slices.Equal(got.Resources, want.Resources) || !slices.Equal(got.ServicePaused, want.ServicePaused) || !slices.Equal(got.Visitor.Resources, want.Visitor.Resources) || !slices.Equal(got.Visitor.Paused, want.Visitor.Paused) {
			t.Fatal("relocation changed a resource's access, paused state, or path")
		}
		previous = next
	}
}
