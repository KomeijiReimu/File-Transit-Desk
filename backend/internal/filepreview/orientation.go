package filepreview

import (
	"bytes"
	"encoding/binary"
)

// Read just the JPEG frame kind and IFD0 orientation. Never follow nested
// pointers or copy metadata (location, timestamps, etc.) into the preview.
func jpegInfo(data []byte) (orientation int, baseline bool) {
	orientation = 1
	if !bytes.HasPrefix(data, []byte{0xff, 0xd8}) {
		return
	}
	for data = data[2:]; len(data) >= 4 && data[0] == 0xff; {
		marker := data[1]
		if marker == 0xff {
			data = data[1:]
			continue
		}
		if marker == 0xda || marker == 0xd9 {
			break
		}
		size := int(binary.BigEndian.Uint16(data[2:]))
		if size < 2 || size > len(data)-2 {
			break
		}
		part := data[4 : size+2]
		switch marker {
		case 0xc0:
			baseline = len(part) >= 6 && (part[5] == 1 || part[5] == 3)
		case 0xe1:
			if bytes.HasPrefix(part, []byte("Exif\x00\x00")) {
				orientation = tiffOrientation(part[6:])
			}
		}
		data = data[size+2:]
	}
	return
}

func tiffOrientation(data []byte) int {
	if len(data) < 10 {
		return 1
	}
	var order binary.ByteOrder
	switch string(data[:4]) {
	case "II\x2a\x00":
		order = binary.LittleEndian
	case "MM\x00\x2a":
		order = binary.BigEndian
	default:
		return 1
	}
	start := order.Uint32(data[4:])
	if start < 8 || start > uint32(len(data)-2) {
		return 1
	}
	count := int(order.Uint16(data[start:]))
	data = data[start+2:]
	for ; count > 0 && len(data) >= 12; count-- {
		if order.Uint16(data) == 0x0112 && order.Uint16(data[2:]) == 3 && order.Uint32(data[4:]) == 1 {
			if v := order.Uint16(data[8:]); v >= 1 && v <= 8 {
				return int(v)
			}
		}
		data = data[12:]
	}
	return 1
}

func orientPixel(x, y, w, h, orientation int) (int, int) {
	switch orientation {
	case 2, 3, 7, 8:
		x = w - 1 - x
	}
	switch orientation {
	case 3, 4, 6, 7:
		y = h - 1 - y
	}
	if orientation >= 5 {
		return y, x
	}
	return x, y
}
