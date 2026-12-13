//! O(N) radix sort for packed 64-bit sort keys.
//!
//! Sort keys are packed as two 32-bit integers:
//!   High: [layer:4][priority:12][material:16]
//!   Low:  [distance as float32 bit pattern]
//!
//! Radix sort makes 8 byte-passes (4 per word), each O(N).
//! Total: O(8N) = O(N), significantly faster than comparison-based
//! O(N log N) for large command counts.
//!
//! WASM i64 native operations make 64-bit key handling efficient.
//! No BigInt overhead like in JavaScript.

use wasm_bindgen::prelude::*;

/// Radix sort on packed 64-bit keys (high + low 32-bit words).
///
/// Sorts the `indices` array in-place based on the corresponding key values.
/// Uses 8-bit radix (256 buckets) for 8 passes total.
///
/// # Parameters
/// - `indices`: Pointer to u32 array of command indices to sort
/// - `keys_high`: Pointer to u32 array of high 32-bit key words
/// - `keys_low`: Pointer to u32 array of low 32-bit key words
/// - `count`: Number of elements to sort
/// - `temp`: Pointer to u32 scratch array (must be at least `count` elements)
///
/// # Safety
/// All pointers must be valid and point to arrays of at least `count` elements.
#[wasm_bindgen]
pub unsafe fn radix_sort_keys(
    indices: *mut u32,
    keys_high: *const u32,
    keys_low: *const u32,
    count: u32,
    temp: *mut u32,
) {
    let count = count as usize;
    if count <= 1 {
        return;
    }

    let idx_slice = unsafe { core::slice::from_raw_parts_mut(indices, count) };
    let tmp_slice = unsafe { core::slice::from_raw_parts_mut(temp, count) };
    let kh_slice = unsafe { core::slice::from_raw_parts(keys_high, count) };
    let kl_slice = unsafe { core::slice::from_raw_parts(keys_low, count) };

    let mut in_temp = false;

    // 4 byte-passes for the low word (least significant first)
    for byte in 0..4u32 {
        let swapped = if !in_temp {
            radix_pass_slice(idx_slice, tmp_slice, kl_slice, byte)
        } else {
            radix_pass_slice(tmp_slice, idx_slice, kl_slice, byte)
        };
        if swapped {
            in_temp = !in_temp;
        }
    }

    // 4 byte-passes for the high word (most significant last)
    for byte in 0..4u32 {
        let swapped = if !in_temp {
            radix_pass_slice(idx_slice, tmp_slice, kh_slice, byte)
        } else {
            radix_pass_slice(tmp_slice, idx_slice, kh_slice, byte)
        };
        if swapped {
            in_temp = !in_temp;
        }
    }

    if in_temp {
        idx_slice.copy_from_slice(tmp_slice);
    }
}

/// Single radix pass: counting sort on one byte of the key.
/// Skips scatter completely when all elements share the same byte value.
#[inline]
fn radix_pass_slice(src: &[u32], dst: &mut [u32], keys: &[u32], byte_index: u32) -> bool {
    let shift = byte_index * 8;
    let count = src.len();

    let mut counts = [0u32; 256];
    for &idx in src {
        let key_byte = (keys[idx as usize] >> shift) & 0xFF;
        counts[key_byte as usize] += 1;
    }

    let first_byte = ((keys[src[0] as usize] >> shift) & 0xFF) as usize;
    if counts[first_byte] == count as u32 {
        return false;
    }

    let mut sum: u32 = 0;
    for c in &mut counts {
        let cur = *c;
        *c = sum;
        sum += cur;
    }

    for &idx in src {
        let key_byte = ((keys[idx as usize] >> shift) & 0xFF) as usize;
        let dest = counts[key_byte] as usize;
        dst[dest] = idx;
        counts[key_byte] = (dest + 1) as u32;
    }

    true
}

/// Packs a sort key from its components into high and low 32-bit words.
/// Utility function callable from JS for key preparation.
///
/// # Parameters
/// - `layer`: 0-15 (4 bits)
/// - `priority`: 0-4095 (12 bits)
/// - `material`: 0-65535 (16 bits)
/// - `distance`: float32 distance to camera
/// - `back_to_front`: if true, flip distance bits for reverse sort
///
/// # Returns
/// Packed key as [high_word, low_word] via output pointer.
#[wasm_bindgen]
pub unsafe fn pack_sort_key(
    layer: u32,
    priority: u32,
    material: u32,
    distance: f32,
    back_to_front: bool,
    out_high: *mut u32,
    out_low: *mut u32,
) {
    // High 32 bits: [layer:4][priority:12][material:16]
    let high = ((layer & 0xF) << 28) | ((priority & 0xFFF) << 16) | (material & 0xFFFF);

    // Low 32 bits: distance as float32 bit pattern
    let mut dist_bits = distance.to_bits();
    if back_to_front {
        dist_bits = !dist_bits; // Flip bits for reverse sort order
    }

    unsafe {
        *out_high = high;
        *out_low = dist_bits;
    }
}
