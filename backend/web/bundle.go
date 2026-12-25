//go:build embedweb

package web

import (
	"embed"
	"io/fs"
	"strings"
)

//go:embed dist/index.html dist
var bundle embed.FS

func init() {
	err := fs.WalkDir(bundle, "dist", func(name string, item fs.DirEntry, err error) error {
		if err != nil || item.IsDir() {
			return err
		}
		data, err := bundle.ReadFile(name)
		if err != nil {
			return err
		}
		name = strings.TrimPrefix(name, "dist/")
		assets[name] = assetFor(name, data)
		return nil
	})
	if err != nil {
		panic(err)
	}
}
