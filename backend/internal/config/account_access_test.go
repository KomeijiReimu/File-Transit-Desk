package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const (
	memberA = "0123456789abcdef0123456789abcdef"
	memberB = "fedcba9876543210fedcba9876543210"
)

func selectedMembers(keys ...string) *AccountAccess {
	return &AccountAccess{Mode: "selected", Members: keys}
}

func TestAccountAccessValidationAndIsolation(t *testing.T) {
	if got, err := NormalizeAccountAccess(nil); err != nil || got != nil {
		t.Fatal("legacy policy changed")
	}
	if CloneDirs(nil) != nil || CloneDirs([]Dir{}) == nil {
		t.Fatal("nil and empty lists conflated")
	}
	for _, invalid := range []*AccountAccess{
		{}, {Mode: "all"}, {Mode: "other", Members: []string{memberA}}, selectedMembers(),
		selectedMembers(""), selectedMembers("42"), selectedMembers(strings.ToUpper(memberB)),
		selectedMembers(memberA, " "+memberA), selectedMembers(strings.Repeat("g", 32)),
	} {
		if _, err := NormalizeAccountAccess(invalid); err == nil {
			t.Errorf("accepted invalid policy: %+v", invalid)
		}
		cfg := validTestConfig()
		d := cfg.Resources()[0]
		d.AccountAccess = invalid
		cfg.SetResources([]Dir{d})
		if cfg.Resources()[0].AccountAccess == nil {
			t.Fatal("invalid input silently reopened resource")
		}
		if _, err := cfg.NormalizedClone(); err == nil {
			t.Fatalf("invalid config accepted: %+v", invalid)
		}
	}
	input := selectedMembers(memberB, memberA, memberB)
	got, err := NormalizeAccountAccess(input)
	if err != nil || !slices.Equal(got.Members, []string{memberA, memberB}) || input.Members[0] != memberB {
		t.Fatalf("canonical access: %+v %v", got, err)
	}
	if !SameAccountAccess(input, got) || SameAccountAccess(nil, got) || SameAccountAccess(got, selectedMembers(memberA)) {
		t.Fatal("set equivalence")
	}
	cfg := validTestConfig()
	d := cfg.Resources()[0]
	d.AccountAccess = input
	cfg.SetResources([]Dir{d})
	if !SameDir(d, cfg.Resources()[0]) {
		t.Fatal("equivalent copies differ")
	}
	input.Members[0] = "mutated"
	read, _ := cfg.Dir(d.ID)
	read.AccountAccess.Members[0] = "mutated"
	cfg.Resources()[0].AccountAccess.Mode = "mutated"
	cfg.Clone().Storage.Dirs[0].AccountAccess.Members[0] = "mutated"
	if !SameAccountAccess(cfg.Resources()[0].AccountAccess, got) {
		t.Fatal("copy changed stored policy")
	}
	paused := cfg.Resources()[0]
	paused.Disabled = true
	if SameDir(paused, cfg.Resources()[0]) || !CloneDir(paused).Disabled {
		t.Fatal("lost disabled flag")
	}
	encoded, err := json.Marshal(paused)
	if err != nil || !strings.Contains(string(encoded), `"accountAccess":{"mode":"selected","members":`) {
		t.Fatalf("JSON contract: %s %v", encoded, err)
	}
}

func TestAccountAccessLayeredEditMoveClear(t *testing.T) {
	root := t.TempDir()
	bootstrap := filepath.Join(root, "config.yaml")
	settings := filepath.Join(root, "settings.yaml")
	if err := SaveHostConfig(bootstrap, validTestConfig(), true); err != nil {
		t.Fatal(err)
	}
	base := `accounts: {totp_enabled: false}
storage:
  dirs:
    - id: shared
      path: ./shared
      allow_download: true
      plugin_flag: false
`
	write := func(extra string) {
		t.Helper()
		if err := os.WriteFile(settings, []byte(base+extra), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, raw := range []string{"null", "{}", "{mode: all}", "{mode: selected, members: []}", "{mode: selected, members: [unknown]}"} {
		write("      account_access: " + raw + "\n")
		if _, err := Load(bootstrap); err == nil {
			t.Fatalf("accepted policy %q", raw)
		}
	}
	write("")
	load := func() *Config {
		t.Helper()
		cfg, err := Load(bootstrap)
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	if load().Resources()[0].AccountAccess != nil {
		t.Fatal("legacy resource changed")
	}
	edit := func(kind string, a *AccountAccess) string {
		t.Helper()
		cfg := load()
		d := cfg.Resources()[0]
		d.Type, d.AccountAccess = kind, a
		cfg.SetResources([]Dir{d})
		if err := SaveAtomic(bootstrap, cfg); err != nil {
			t.Fatal(err)
		}
		got := load().Resources()[0]
		if !SameDir(d, got) {
			t.Fatalf("round trip: %+v wanted %+v", got, d)
		}
		data, err := os.ReadFile(settings)
		if err != nil || !strings.Contains(string(data), "plugin_flag: false") {
			t.Fatalf("extension lost: %s %v", data, err)
		}
		return string(data)
	}
	edit(ResourceDirectory, selectedMembers(memberA))
	write("      account_access: {mode: selected, members: [" + memberB + ", " + memberA + ", " + memberB + "], policy_extension: keep}\n")
	canonical := edit(ResourceDirectory, selectedMembers(memberA, memberB))
	if strings.Count(canonical, memberB) != 1 || strings.Index(canonical, memberA) > strings.Index(canonical, memberB) {
		t.Fatalf("not canonical: %s", canonical)
	}
	if moved := edit(ResourceFile, selectedMembers(memberB)); !strings.Contains(moved, "policy_extension: keep") {
		t.Fatalf("policy extension lost: %s", moved)
	}
	if cleared := edit(ResourceDirectory, nil); strings.Contains(cleared, "account_access") {
		t.Fatalf("stale cross-type policy: %s", cleared)
	}
	edit(ResourceDirectory, selectedMembers(memberA))
	if cleared := edit(ResourceDirectory, nil); strings.Contains(cleared, "account_access") {
		t.Fatalf("stale policy: %s", cleared)
	}
}

func TestAccountAccessPausedServiceOnly(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "host.yaml")
	d := Dir{ID: "shared", Type: ResourceDirectory, Path: root, AllowDownload: true, Disabled: true, AccountAccess: selectedMembers(memberB, memberA, memberA)}
	p := HostProfile{Mode: "server", Host: "127.0.0.1", Port: 17878, Resources: []Dir{}, ServicePaused: []Dir{d}}
	if err := p.Save(path); err != nil {
		t.Fatal(err)
	}
	got, err := LoadHostProfile(path)
	if err != nil || len(got.ServicePaused) != 1 || !SameDir(got.ServicePaused[0], d) || !slices.Equal(got.ServicePaused[0].AccountAccess.Members, []string{memberA, memberB}) {
		t.Fatalf("paused: %+v %v", got, err)
	}
	if len(d.AccountAccess.Members) != 3 {
		t.Fatal("save mutated caller")
	}
	p.ServicePaused[0].AccountAccess = &AccountAccess{Mode: "all"}
	if err := p.Save(path); err == nil {
		t.Fatal("persisted all instead of absence")
	}
	p.ServicePaused = nil
	p.Resources = []Dir{d}
	if err := p.Save(path); err == nil {
		t.Fatal("token-only policy accepted account restrictions")
	}
	p.Resources = []Dir{}
	p.Visitor = &HostVisitor{Paused: []Dir{d}}
	if err := p.Save(path); err == nil {
		t.Fatal("visitor accepted account restrictions")
	}
}
