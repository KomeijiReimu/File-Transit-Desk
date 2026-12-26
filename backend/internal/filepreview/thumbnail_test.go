package filepreview

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestThumbnailPhoneOrientation(t *testing.T) {
	photo := image.NewGray(image.Rect(0, 0, 480, 240))
	for y := 0; y < 240; y++ {
		for x := 240; x < 480; x++ {
			photo.SetGray(x, y, color.Gray{Y: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, photo, nil); err != nil {
		t.Fatal(err)
	}
	for _, order := range []binary.AppendByteOrder{binary.LittleEndian, binary.BigEndian} {
		segment := []byte("Exif\x00\x00II")
		if order == binary.BigEndian {
			segment = []byte("Exif\x00\x00MM")
		}
		segment = order.AppendUint16(segment, 42)
		segment = order.AppendUint32(segment, 8)
		segment = order.AppendUint16(segment, 1)
		segment = order.AppendUint16(segment, 0x0112)
		segment = order.AppendUint16(segment, 3)
		segment = order.AppendUint32(segment, 1)
		segment = order.AppendUint16(segment, 6) // 90 degrees clockwise
		segment = append(segment, make([]byte, 6)...)
		raw := binary.BigEndian.AppendUint16([]byte{0xff, 0xd8, 0xff, 0xe1}, uint16(len(segment)+2))
		raw = append(raw, segment...)
		raw = append(raw, buf.Bytes()[2:]...)
		if o, baseline := jpegInfo(raw); o != 6 || !baseline {
			t.Fatalf("unexpected JPEG info %d %t", o, baseline)
		}
		out, err := Thumbnail(raw, ".jpeg")
		if err != nil || bytes.Contains(out, []byte("Exif")) {
			t.Fatal("metadata should not be forwarded", err)
		}
		img, err := jpeg.Decode(bytes.NewReader(out))
		if err != nil || img.Bounds().Size() != image.Pt(96, 192) {
			t.Fatal("expected upright portrait", err)
		}
		top, _, _, _ := img.At(48, 16).RGBA()
		bottom, _, _, _ := img.At(48, 176).RGBA()
		if top >= bottom {
			t.Fatal("photo was rotated in the wrong direction")
		}
	}
}

func TestThumbnailLimitsAndMatte(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, 3, 1))); err != nil {
		t.Fatal(err)
	}
	thumb, err := Thumbnail(buf.Bytes(), ".png")
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(thumb))
	if err != nil || img.Bounds().Size() != image.Pt(3, 1) {
		t.Fatal("small preview was enlarged", err)
	}
	if r, _, _, _ := img.At(0, 0).RGBA(); r < 65000 {
		t.Fatal("transparent pixel should have a white background")
	}
	if _, err := Thumbnail(buf.Bytes(), ".jpg"); err == nil {
		t.Fatal("wrong format accepted")
	}
	buf.Reset()
	if err := gif.Encode(&buf, image.NewGray(image.Rect(0, 0, 8, 6)), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := Thumbnail(buf.Bytes(), ".gif"); err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{[]byte("GIF89a\xff\x7f\xff\x7f\x00\x00\x00"), buf.Bytes()[:10], make([]byte, 8<<20+1)} {
		if _, err := Thumbnail(data, ".gif"); err == nil {
			t.Fatal("oversized or incomplete image accepted")
		}
	}
}
