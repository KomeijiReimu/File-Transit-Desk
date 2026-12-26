package filepreview

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
)

var errThumbnail = errors.New("image unavailable for thumbnail")

// Only the explicitly selected raster decoder sees the immutable input. Probe
// dimensions on those same bytes before allocating any pixel buffers.
func Thumbnail(data []byte, ext string) ([]byte, error) {
	if len(data) > 8<<20 {
		return nil, errThumbnail
	}
	var probe func(io.Reader) (image.Config, error)
	var decode func(io.Reader) (image.Image, error)
	maxPixels := 4 << 20
	orientation := 1
	switch ext {
	case ".jpg", ".jpeg":
		probe, decode = jpeg.DecodeConfig, jpeg.Decode
		var baseline bool
		orientation, baseline = jpegInfo(data)
		// Progressive JPEG retains full coefficient blocks. Only baseline
		// one- and three-component photos get the larger phone-photo budget.
		if baseline {
			maxPixels = 13 << 20 // includes 4032 × 3024 phone photos
		}
	case ".png":
		probe, decode = png.DecodeConfig, png.Decode
	case ".gif":
		probe, decode = gif.DecodeConfig, gif.Decode // first frame only
	default:
		return nil, errThumbnail
	}
	cfg, err := probe(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 8192 || cfg.Height > 8192 || cfg.Width*cfg.Height > maxPixels {
		return nil, errThumbnail
	}
	src, err := decode(bytes.NewReader(data))
	if err != nil {
		return nil, errThumbnail
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 || w > cfg.Width || h > cfg.Height {
		return nil, errThumbnail
	}
	const edge = 192
	long := max(edge, w, h)
	w, h = max(1, w*edge/long), max(1, h*edge/long)
	size := image.Pt(w, h)
	if orientation >= 5 {
		size = image.Pt(h, w)
	}
	dst := image.NewRGBA(image.Rectangle{Max: size})
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			// Sample four points per destination pixel, on a white matte. The
			// cost of resizing is bounded by the output, not the input area.
			var red, green, blue uint32
			for _, dy := range []int{1, 3} {
				for _, dx := range []int{1, 3} {
					r, g, b0, a := src.At(b.Min.X+(4*x+dx)*b.Dx()/(4*w), b.Min.Y+(4*y+dy)*b.Dy()/(4*h)).RGBA()
					white := 65535 - a
					red += r + white
					green += g + white
					blue += b0 + white
				}
			}
			px, py := orientPixel(x, y, w, h, orientation)
			dst.SetRGBA(px, py, color.RGBA{R: uint8(red >> 10), G: uint8(green >> 10), B: uint8(blue >> 10), A: 255})
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 82}); err != nil || out.Len() > 64<<10 {
		return nil, errThumbnail
	}
	return out.Bytes(), nil
}
