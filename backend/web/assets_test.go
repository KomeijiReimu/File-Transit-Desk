package web

import "testing"

func TestSeparateNavigation(t *testing.T) {
	build := map[string]Asset{"index.html": assetFor("index.html", []byte("index")), "assets/app.js": assetFor("assets/app.js", []byte("js"))}
	for _, tc := range []struct {
		path          string
		control, want bool
	}{
		{"/", false, true}, {"/share/token", false, true}, {"/control", true, true}, {"/control", false, false}, {"/files", true, false},
		{"/assets/app.js", true, true}, {"/assets/missing.js", false, false}, {"/api/absent", false, false}, {"/t/absent", false, false},
		{"/control/api/save", true, false}, {"/../index.html", true, false}, {"//index.html", false, false},
	} {
		if _, ok := lookup(build, tc.path, tc.control); ok != tc.want {
			t.Errorf("%+v: got %t", tc, ok)
		}
	}
}
