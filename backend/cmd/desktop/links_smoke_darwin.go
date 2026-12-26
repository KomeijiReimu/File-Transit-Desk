//go:build darwin && cgo && macos_smoke

package main

/*
#include <stdlib.h>
int ftdExerciseControlLink(const char *base, const char *target, int expected);
*/
import "C"

import "unsafe"

func exerciseControlLink(base, target string, expected int) bool {
	doc, link := C.CString(base), C.CString(target)
	defer C.free(unsafe.Pointer(doc))
	defer C.free(unsafe.Pointer(link))
	return C.ftdExerciseControlLink(doc, link, C.int(expected)) != 0
}
