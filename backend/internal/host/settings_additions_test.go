package host

import (
	"path/filepath"
	"testing"

	"filetrans-backend/internal/config"
)

func TestApplyWithAdditionsLiveVisitor(t *testing.T) {
	c := testDesk(t, t.TempDir())
	if err := c.Save(localDeskSettings(t, c)); err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	before := c.State()
	in := before.Settings
	input := t.TempDir() + string(filepath.Separator) + "."
	real, err := filepath.EvalSymlinks(input)
	if err != nil {
		t.Fatal(err)
	}
	in.Resources = append(in.Resources, config.Dir{Type: config.ResourceDirectory, Path: input})
	// The path resolves and gets an ID before the permission check fails.
	if added, err := c.ApplyWithAdditions(in); err == nil || added != nil {
		t.Fatalf("failed apply returned %v, %v", added, err)
	}
	in.Resources[1].AllowUpload = true
	added, err := c.ApplyWithAdditions(in)
	if err != nil {
		t.Fatal(err)
	}
	after := c.State()
	if !after.Running || after.ManagementID != before.ManagementID || len(after.Settings.Resources) != 2 {
		t.Fatal("addition did not update the live visitor service")
	}
	saved := after.Settings.Resources[1]
	if saved.ID == "" || saved.Path != real || len(added) != 1 || added[0] != (ResourceAddition{InputPath: input, Path: real, ID: saved.ID}) {
		t.Fatalf("got %v for saved resource %v", added, saved)
	}
}
