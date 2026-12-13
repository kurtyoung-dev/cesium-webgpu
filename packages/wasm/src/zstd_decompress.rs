//! Pure-Rust RFC 8878 Zstandard (`zstd`) frame decoder for PMTiles and 3D Tiles payloads.
//!
//! Supports:
//! - Standard Zstandard frames (`0xFD2FB528`) and skippable frames (`0x184D2A50..=0x184D2A5F`)
//! - Frame headers (`Window_Descriptor`, `Dictionary_ID`, `Frame_Content_Size`, `Content_Checksum`)
//! - Raw blocks (`Block_Type = 0`), RLE blocks (`Block_Type = 1`), and Compressed blocks (`Block_Type = 2`)
//! - Raw, RLE, and Huffman-compressed (1-stream & 4-stream, FSE or direct weights) literals
//! - Predefined, RLE, FSE-compressed, and Repeat sequence tables + repeat-offset `[1, 4, 8]` state machine

use wasm_bindgen::prelude::*;

const ZSTD_MAGIC: u32 = 0xfd2f_b528;
const SKIPPABLE_MAGIC_LOW: u32 = 0x184d_2a50;
const SKIPPABLE_MAGIC_HIGH: u32 = 0x184d_2a5f;

const ERR_INVALID: u32 = 0xffff_ffff;
const ERR_DST_TOO_SMALL: u32 = 0xffff_fffe;

const LL_BASE: [u32; 36] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64,
    128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
];
const LL_BITS: [u8; 36] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11,
    12, 13, 14, 15, 16,
];

const ML_BASE: [u32; 53] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
    28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027,
    2051, 4099, 8195, 16387, 32771, 65539,
];
const ML_BITS: [u8; 53] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
];

const LL_DEFAULT_NORM: [i16; 36] = [
    4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
    -1, -1, -1, -1,
];
const ML_DEFAULT_NORM: [i16; 53] = [
    1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1,
];
const OF_DEFAULT_NORM: [i16; 29] = [
    1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
];

#[derive(Clone, Copy)]
struct FseEntry {
    symbol: u8,
    num_bits: u8,
    base_state: u16,
}

#[derive(Clone)]
struct FseTable {
    acc_log: u8,
    entries: Vec<FseEntry>,
}

#[derive(Clone)]
struct HuffTable {
    max_bits: u8,
    symbols: Vec<u8>,
    num_bits: Vec<u8>,
}

struct ForwardBitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> ForwardBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bits(&mut self, n: u8) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        let total_bits = self.data.len() * 8;
        if self.bit_pos + (n as usize) > total_bits {
            return None;
        }
        let mut val = 0u32;
        for i in 0..(n as usize) {
            let b_idx = (self.bit_pos + i) >> 3;
            let bit_idx = (self.bit_pos + i) & 7;
            if ((self.data[b_idx] >> bit_idx) & 1) != 0 {
                val |= 1u32 << i;
            }
        }
        self.bit_pos += n as usize;
        Some(val)
    }

    fn bytes_consumed(&self) -> usize {
        (self.bit_pos + 7) >> 3
    }
}

struct ReverseBitReader<'a> {
    data: &'a [u8],
    bit_cursor: isize, // index of next highest unread bit + 1
}

impl<'a> ReverseBitReader<'a> {
    fn new(data: &'a [u8]) -> Option<Self> {
        if data.is_empty() {
            return None;
        }
        let last = data[data.len() - 1];
        if last == 0 {
            return None;
        }
        let highest_bit = 7 - (last.leading_zeros() as isize);
        let bit_cursor = ((data.len() - 1) as isize) * 8 + highest_bit;
        Some(Self { data, bit_cursor })
    }

    #[inline(always)]
    fn bits_remaining(&self) -> isize {
        self.bit_cursor
    }

    fn read_bits(&mut self, n: u8) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        let nb = n as isize;
        let mut val = 0u32;
        for _ in 0..nb {
            self.bit_cursor -= 1;
            let bit = if self.bit_cursor >= 0 {
                let b_idx = (self.bit_cursor as usize) >> 3;
                let bit_idx = (self.bit_cursor as usize) & 7;
                ((self.data[b_idx] >> bit_idx) & 1) as u32
            } else {
                0
            };
            val = (val << 1) | bit;
        }
        Some(val)
    }

    fn peek_bits(&self, n: u8) -> u32 {
        if n == 0 {
            return 0;
        }
        let mut cur = self.bit_cursor;
        let mut val = 0u32;
        for _ in 0..(n as usize) {
            cur -= 1;
            let bit = if cur >= 0 {
                let b_idx = (cur as usize) >> 3;
                let bit_idx = (cur as usize) & 7;
                ((self.data[b_idx] >> bit_idx) & 1) as u32
            } else {
                0
            };
            val = (val << 1) | bit;
        }
        val
    }

    fn consume(&mut self, n: u8) {
        self.bit_cursor -= n as isize;
    }
}

fn build_fse_table(norm: &[i16], acc_log: u8) -> Option<FseTable> {
    if acc_log == 0 || acc_log > 15 {
        return None;
    }
    let table_size = 1usize << acc_log;
    let mut entries = vec![
        FseEntry {
            symbol: 0,
            num_bits: 0,
            base_state: 0,
        };
        table_size
    ];
    let mut symbol_next = vec![0u16; norm.len()];
    let mut high_threshold = table_size;

    for (s, &cnt) in norm.iter().enumerate() {
        if cnt == -1 {
            if high_threshold == 0 {
                return None;
            }
            high_threshold -= 1;
            entries[high_threshold].symbol = s as u8;
            symbol_next[s] = 1;
        } else if cnt > 0 {
            symbol_next[s] = cnt as u16;
        }
    }

    let step = (table_size >> 1) + (table_size >> 3) + 3;
    let mask = table_size - 1;
    let mut pos = 0usize;

    for (s, &cnt) in norm.iter().enumerate() {
        if cnt <= 0 {
            continue;
        }
        for _ in 0..(cnt as usize) {
            entries[pos].symbol = s as u8;
            pos = (pos + step) & mask;
            while pos >= high_threshold {
                pos = (pos + step) & mask;
            }
        }
    }
    if pos != 0 {
        return None;
    }

    for entry in &mut entries {
        let s = entry.symbol as usize;
        let next_s = symbol_next[s] as usize;
        symbol_next[s] += 1;
        let high_bit = (usize::BITS - 1 - next_s.leading_zeros()) as u8;
        let nb = acc_log.checked_sub(high_bit)?;
        entry.num_bits = nb;
        entry.base_state = ((next_s << nb) - table_size) as u16;
    }

    Some(FseTable { acc_log, entries })
}

fn read_fse_norm(src: &[u8], max_symbol_limit: usize, max_acc_log: u8) -> Option<(FseTable, usize)> {
    let mut br = ForwardBitReader::new(src);
    let acc_log = (br.read_bits(4)? as u8) + 5;
    if acc_log > max_acc_log {
        return None;
    }
    let mut remaining = (1i32 << acc_log) + 1;
    let mut norm = Vec::with_capacity(max_symbol_limit + 1);
    let mut sym = 0usize;
    let mut prev_zero = false;

    while remaining > 1 && sym <= max_symbol_limit {
        if prev_zero {
            let mut repeat = 0usize;
            loop {
                let code = br.read_bits(2)?;
                repeat += code as usize;
                if code < 3 {
                    break;
                }
            }
            while repeat > 0 && sym <= max_symbol_limit {
                norm.push(0);
                sym += 1;
                repeat -= 1;
            }
            prev_zero = false;
            if sym > max_symbol_limit {
                break;
            }
        }

        let max_bits = (u32::BITS - (remaining as u32).leading_zeros()) as u8;
        let threshold = (1i32 << max_bits) - 1 - remaining;
        let small = br.read_bits(max_bits - 1)? as i32;
        let count_raw = if small < threshold {
            small
        } else {
            let extra = br.read_bits(1)? as i32;
            let full = small + (extra << (max_bits - 1));
            if full >= (1i32 << (max_bits - 1)) {
                full - threshold
            } else {
                full
            }
        };

        let prob = count_raw - 1;
        norm.push(prob as i16);
        sym += 1;
        prev_zero = prob == 0;
        if prob == -1 {
            remaining -= 1;
        } else if prob > 0 {
            remaining -= prob;
        }
    }

    if remaining != 1 {
        return None;
    }
    let consumed = br.bytes_consumed();
    let tbl = build_fse_table(&norm, acc_log)?;
    Some((tbl, consumed))
}

fn build_huff_table(weights: &[u8]) -> Option<HuffTable> {
    let mut sum = 0u32;
    for &w in weights {
        if w > 0 {
            if w > 12 {
                return None;
            }
            sum += 1u32 << (w - 1);
        }
    }
    if sum == 0 {
        return None;
    }
    let max_bits = (u32::BITS - sum.leading_zeros()) as u8;
    let total_power = 1u32 << max_bits;
    if sum > total_power {
        return None;
    }
    let rem = total_power - sum;
    if rem == 0 || (rem & (rem - 1)) != 0 {
        return None;
    }
    let last_weight = (rem.trailing_zeros() as u8) + 1;
    let mut full_weights = Vec::with_capacity(weights.len() + 1);
    full_weights.extend_from_slice(weights);
    full_weights.push(last_weight);

    let mut rank_count = [0usize; 16];
    for &w in &full_weights {
        rank_count[w as usize] += 1;
    }

    let table_size = 1usize << max_bits;
    let mut symbols = vec![0u8; table_size];
    let mut num_bits = vec![0u8; table_size];

    let mut rank_idx = [0usize; 16];
    let mut cur = 0usize;
    for w in 1..=(max_bits as usize) {
        rank_idx[w] = cur;
        let len_for_sym = 1usize << (w - 1);
        cur += rank_count[w] * len_for_sym;
    }
    if cur != table_size {
        return None;
    }

    for (sym, &w) in full_weights.iter().enumerate() {
        if w == 0 {
            continue;
        }
        let nb = max_bits + 1 - w;
        let span = 1usize << (w - 1);
        let start = rank_idx[w as usize];
        for k in 0..span {
            symbols[start + k] = sym as u8;
            num_bits[start + k] = nb;
        }
        rank_idx[w as usize] += span;
    }

    Some(HuffTable {
        max_bits,
        symbols,
        num_bits,
    })
}

fn read_huff_table(src: &[u8]) -> Option<(HuffTable, usize)> {
    if src.is_empty() {
        return None;
    }
    let hdr = src[0];
    if hdr >= 128 {
        let num_weights = (hdr as usize) - 127;
        let bytes_needed = (num_weights + 1) / 2;
        if src.len() < 1 + bytes_needed {
            return None;
        }
        let mut weights = Vec::with_capacity(num_weights);
        for i in 0..num_weights {
            let b = src[1 + (i >> 1)];
            let w = if (i & 1) == 0 { b >> 4 } else { b & 0x0f };
            weights.push(w);
        }
        let tbl = build_huff_table(&weights)?;
        Some((tbl, 1 + bytes_needed))
    } else {
        let comp_size = hdr as usize;
        if comp_size == 0 || src.len() < 1 + comp_size {
            return None;
        }
        let payload = &src[1..1 + comp_size];
        let (fse_tbl, fse_hdr_len) = read_fse_norm(payload, 12, 6)?;
        if fse_hdr_len >= payload.len() {
            return None;
        }
        let mut rbr = ReverseBitReader::new(&payload[fse_hdr_len..])?;
        let mut state1 = rbr.read_bits(fse_tbl.acc_log)? as usize;
        let mut state2 = rbr.read_bits(fse_tbl.acc_log)? as usize;
        let mut weights = Vec::with_capacity(255);
        loop {
            let e1 = fse_tbl.entries[state1];
            weights.push(e1.symbol);
            if rbr.bits_remaining() < (e1.num_bits as isize) {
                let e2 = fse_tbl.entries[state2];
                weights.push(e2.symbol);
                break;
            }
            state1 = (e1.base_state as usize) + (rbr.read_bits(e1.num_bits)? as usize);

            let e2 = fse_tbl.entries[state2];
            weights.push(e2.symbol);
            if rbr.bits_remaining() < (e2.num_bits as isize) {
                let e1_last = fse_tbl.entries[state1];
                weights.push(e1_last.symbol);
                break;
            }
            state2 = (e2.base_state as usize) + (rbr.read_bits(e2.num_bits)? as usize);
            if weights.len() > 255 {
                return None;
            }
        }
        let tbl = build_huff_table(&weights)?;
        Some((tbl, 1 + comp_size))
    }
}

fn decode_huff_stream(stream: &[u8], tbl: &HuffTable, out: &mut [u8]) -> Option<()> {
    let mut rbr = ReverseBitReader::new(stream)?;
    for dst in out.iter_mut() {
        let idx = rbr.peek_bits(tbl.max_bits) as usize;
        *dst = tbl.symbols[idx];
        rbr.consume(tbl.num_bits[idx]);
    }
    if rbr.bits_remaining() != 0 {
        return None;
    }
    Some(())
}

fn parse_frame_header(src: &[u8]) -> Option<(usize, Option<usize>, bool)> {
    if src.len() < 5 {
        return None;
    }
    let magic = u32::from_le_bytes([src[0], src[1], src[2], src[3]]);
    if magic != ZSTD_MAGIC {
        return None;
    }
    let fhd = src[4];
    if (fhd & 0x08) != 0 {
        return None; // reserved bit must be zero
    }
    let fcs_flag = (fhd >> 6) & 3;
    let single_segment = ((fhd >> 5) & 1) != 0;
    let has_checksum = ((fhd >> 2) & 1) != 0;
    let dict_id_flag = fhd & 3;

    let mut pos = 5usize;
    if !single_segment {
        if pos >= src.len() {
            return None;
        }
        pos += 1; // Window_Descriptor
    }
    let dict_bytes = match dict_id_flag {
        0 => 0usize,
        1 => 1usize,
        2 => 2usize,
        _ => 4usize,
    };
    if pos + dict_bytes > src.len() {
        return None;
    }
    if dict_bytes > 0 {
        // Dictionary-dependent frames are unsupported without external dictionary.
        let mut dict_id = 0u32;
        for i in 0..dict_bytes {
            dict_id |= (src[pos + i] as u32) << (i * 8);
        }
        if dict_id != 0 {
            return None;
        }
    }
    pos += dict_bytes;

    let fcs_bytes = match fcs_flag {
        0 => {
            if single_segment {
                1usize
            } else {
                0usize
            }
        }
        1 => 2usize,
        2 => 4usize,
        _ => 8usize,
    };
    if pos + fcs_bytes > src.len() {
        return None;
    }
    let content_size = match fcs_bytes {
        0 => None,
        1 => Some(src[pos] as usize),
        2 => Some((u16::from_le_bytes([src[pos], src[pos + 1]]) as usize) + 256),
        4 => Some(u32::from_le_bytes([src[pos], src[pos + 1], src[pos + 2], src[pos + 3]]) as usize),
        8 => {
            let v = u64::from_le_bytes([
                src[pos],
                src[pos + 1],
                src[pos + 2],
                src[pos + 3],
                src[pos + 4],
                src[pos + 5],
                src[pos + 6],
                src[pos + 7],
            ]);
            usize::try_from(v).ok()
        }
        _ => None,
    };
    pos += fcs_bytes;

    Some((pos, content_size, has_checksum))
}

fn build_rle_fse_table(symbol: u8) -> FseTable {
    FseTable {
        acc_log: 0,
        entries: vec![FseEntry {
            symbol,
            num_bits: 0,
            base_state: 0,
        }],
    }
}

// XXH64 routines after Yann Collet's xxHash reference implementation (BSD 2-Clause; see LICENSE.md).
fn xxh64_round(acc: u64, input: u64) -> u64 {
    const P2: u64 = 0xc2b2_ae3d_27d4_eb4f;
    const P1: u64 = 0x9e37_79b1_85eb_ca87;
    acc.wrapping_add(input.wrapping_mul(P2))
        .rotate_left(31)
        .wrapping_mul(P1)
}

fn xxh64_merge_round(mut acc: u64, val: u64) -> u64 {
    const P1: u64 = 0x9e37_79b1_85eb_ca87;
    const P4: u64 = 0x85eb_ca77_c2b2_ae63;
    let v = xxh64_round(0, val);
    acc ^= v;
    acc.wrapping_mul(P1).wrapping_add(P4)
}

fn xxh64_seed0(data: &[u8]) -> u64 {
    const P1: u64 = 0x9e37_79b1_85eb_ca87;
    const P2: u64 = 0xc2b2_ae3d_27d4_eb4f;
    const P3: u64 = 0x1656_67b1_9e37_79f9;
    const P4: u64 = 0x85eb_ca77_c2b2_ae63;
    const P5: u64 = 0x27d4_eb2f_1656_67c5;

    let len = data.len();
    let mut p = 0usize;
    let mut h64: u64 = if len >= 32 {
        let mut v1 = P1.wrapping_add(P2);
        let mut v2 = P2;
        let mut v3 = 0u64;
        let mut v4 = 0u64.wrapping_sub(P1);
        while p + 32 <= len {
            let k1 = u64::from_le_bytes(data[p..p + 8].try_into().unwrap());
            let k2 = u64::from_le_bytes(data[p + 8..p + 16].try_into().unwrap());
            let k3 = u64::from_le_bytes(data[p + 16..p + 24].try_into().unwrap());
            let k4 = u64::from_le_bytes(data[p + 24..p + 32].try_into().unwrap());
            v1 = xxh64_round(v1, k1);
            v2 = xxh64_round(v2, k2);
            v3 = xxh64_round(v3, k3);
            v4 = xxh64_round(v4, k4);
            p += 32;
        }
        let mut h = v1
            .rotate_left(1)
            .wrapping_add(v2.rotate_left(7))
            .wrapping_add(v3.rotate_left(12))
            .wrapping_add(v4.rotate_left(18));
        h = xxh64_merge_round(h, v1);
        h = xxh64_merge_round(h, v2);
        h = xxh64_merge_round(h, v3);
        xxh64_merge_round(h, v4)
    } else {
        P5
    };

    h64 = h64.wrapping_add(len as u64);

    while p + 8 <= len {
        let k1 = u64::from_le_bytes(data[p..p + 8].try_into().unwrap());
        let k = xxh64_round(0, k1);
        h64 ^= k;
        h64 = h64.rotate_left(27).wrapping_mul(P1).wrapping_add(P4);
        p += 8;
    }

    if p + 4 <= len {
        let k1 = u32::from_le_bytes(data[p..p + 4].try_into().unwrap()) as u64;
        h64 ^= k1.wrapping_mul(P1);
        h64 = h64.rotate_left(23).wrapping_mul(P2).wrapping_add(P3);
        p += 4;
    }

    while p < len {
        h64 ^= (data[p] as u64).wrapping_mul(P5);
        h64 = h64.rotate_left(11).wrapping_mul(P1);
        p += 1;
    }

    h64 ^= h64 >> 33;
    h64 = h64.wrapping_mul(P2);
    h64 ^= h64 >> 29;
    h64 = h64.wrapping_mul(P3);
    h64 ^ (h64 >> 32)
}

fn decode_zstd_all(src: &[u8], dst: &mut [u8]) -> Result<usize, u32> {
    let mut pos = 0usize;
    let mut out_pos = 0usize;

    while pos < src.len() {
        if pos + 4 > src.len() {
            return Err(ERR_INVALID);
        }
        let magic = u32::from_le_bytes([src[pos], src[pos + 1], src[pos + 2], src[pos + 3]]);
        if (SKIPPABLE_MAGIC_LOW..=SKIPPABLE_MAGIC_HIGH).contains(&magic) {
            if pos + 8 > src.len() {
                return Err(ERR_INVALID);
            }
            let skip_len = u32::from_le_bytes([
                src[pos + 4],
                src[pos + 5],
                src[pos + 6],
                src[pos + 7],
            ]) as usize;
            if pos + 8 + skip_len > src.len() {
                return Err(ERR_INVALID);
            }
            pos += 8 + skip_len;
            continue;
        }

        let (hdr_len, fcs, has_checksum) =
            parse_frame_header(&src[pos..]).ok_or(ERR_INVALID)?;
        pos += hdr_len;
        let frame_out_start = out_pos;

        let mut huff_prev: Option<HuffTable> = None;
        let mut ll_prev: Option<FseTable> = None;
        let mut of_prev: Option<FseTable> = None;
        let mut ml_prev: Option<FseTable> = None;
        let mut rep = [1usize, 4usize, 8usize];

        loop {
            if pos + 3 > src.len() {
                return Err(ERR_INVALID);
            }
            let bh = (src[pos] as u32)
                | ((src[pos + 1] as u32) << 8)
                | ((src[pos + 2] as u32) << 16);
            pos += 3;
            let last_block = (bh & 1) != 0;
            let block_type = (bh >> 1) & 3;
            let block_size = (bh >> 3) as usize;

            match block_type {
                0 => {
                    // Raw_Block
                    if pos + block_size > src.len() {
                        return Err(ERR_INVALID);
                    }
                    if out_pos + block_size > dst.len() {
                        return Err(ERR_DST_TOO_SMALL);
                    }
                    dst[out_pos..out_pos + block_size]
                        .copy_from_slice(&src[pos..pos + block_size]);
                    pos += block_size;
                    out_pos += block_size;
                }
                1 => {
                    // RLE_Block
                    if pos + 1 > src.len() {
                        return Err(ERR_INVALID);
                    }
                    if out_pos + block_size > dst.len() {
                        return Err(ERR_DST_TOO_SMALL);
                    }
                    let byte = src[pos];
                    pos += 1;
                    dst[out_pos..out_pos + block_size].fill(byte);
                    out_pos += block_size;
                }
                2 => {
                    // Compressed_Block
                    if pos + block_size > src.len() || block_size == 0 {
                        return Err(ERR_INVALID);
                    }
                    let block = &src[pos..pos + block_size];
                    pos += block_size;

                    let lit_hdr0 = block[0];
                    let lit_type = lit_hdr0 & 3;
                    let size_fmt = (lit_hdr0 >> 2) & 3;
                    let mut bp = 0usize;

                    let literals: Vec<u8> = match lit_type {
                        0 | 1 => {
                            let regen_size: usize;
                            match size_fmt {
                                0 | 2 => {
                                    regen_size = (lit_hdr0 >> 3) as usize;
                                    bp += 1;
                                }
                                1 => {
                                    if block.len() < 2 {
                                        return Err(ERR_INVALID);
                                    }
                                    regen_size = (((lit_hdr0 >> 4) as usize)
                                        | ((block[1] as usize) << 4))
                                        & 0xfff;
                                    bp += 2;
                                }
                                _ => {
                                    if block.len() < 3 {
                                        return Err(ERR_INVALID);
                                    }
                                    regen_size = ((lit_hdr0 >> 4) as usize)
                                        | ((block[1] as usize) << 4)
                                        | ((block[2] as usize) << 12);
                                    bp += 3;
                                }
                            }
                            if lit_type == 0 {
                                if bp + regen_size > block.len() {
                                    return Err(ERR_INVALID);
                                }
                                let v = block[bp..bp + regen_size].to_vec();
                                bp += regen_size;
                                v
                            } else {
                                if bp + 1 > block.len() {
                                    return Err(ERR_INVALID);
                                }
                                let v = vec![block[bp]; regen_size];
                                bp += 1;
                                v
                            }
                        }
                        2 | 3 => {
                            let (num_streams, regen_size, comp_size, hdr_bytes) = match size_fmt {
                                0 => {
                                    if block.len() < 3 {
                                        return Err(ERR_INVALID);
                                    }
                                    let raw = (block[0] as u32)
                                        | ((block[1] as u32) << 8)
                                        | ((block[2] as u32) << 16);
                                    (1usize, ((raw >> 4) & 0x3ff) as usize, (raw >> 14) as usize, 3usize)
                                }
                                1 => {
                                    if block.len() < 3 {
                                        return Err(ERR_INVALID);
                                    }
                                    let raw = (block[0] as u32)
                                        | ((block[1] as u32) << 8)
                                        | ((block[2] as u32) << 16);
                                    (4usize, ((raw >> 4) & 0x3ff) as usize, (raw >> 14) as usize, 3usize)
                                }
                                2 => {
                                    if block.len() < 4 {
                                        return Err(ERR_INVALID);
                                    }
                                    let raw = u32::from_le_bytes([
                                        block[0], block[1], block[2], block[3],
                                    ]);
                                    (4usize, ((raw >> 4) & 0x3fff) as usize, (raw >> 18) as usize, 4usize)
                                }
                                _ => {
                                    if block.len() < 5 {
                                        return Err(ERR_INVALID);
                                    }
                                    let raw = (block[0] as u64)
                                        | ((block[1] as u64) << 8)
                                        | ((block[2] as u64) << 16)
                                        | ((block[3] as u64) << 24)
                                        | ((block[4] as u64) << 32);
                                    (
                                        4usize,
                                        ((raw >> 4) & 0x3_ffff) as usize,
                                        (raw >> 22) as usize,
                                        5usize,
                                    )
                                }
                            };
                            bp += hdr_bytes;
                            if bp + comp_size > block.len() {
                                return Err(ERR_INVALID);
                            }
                            let lit_payload = &block[bp..bp + comp_size];
                            bp += comp_size;

                            let mut lp = 0usize;
                            let tbl = if lit_type == 2 {
                                let (t, used) =
                                    read_huff_table(lit_payload).ok_or(ERR_INVALID)?;
                                lp += used;
                                huff_prev = Some(t.clone());
                                t
                            } else {
                                huff_prev.clone().ok_or(ERR_INVALID)?
                            };

                            let mut out_lits = vec![0u8; regen_size];
                            if num_streams == 1 {
                                decode_huff_stream(&lit_payload[lp..], &tbl, &mut out_lits)
                                    .ok_or(ERR_INVALID)?;
                            } else {
                                if lp + 6 > lit_payload.len() {
                                    return Err(ERR_INVALID);
                                }
                                let s1 = u16::from_le_bytes([lit_payload[lp], lit_payload[lp + 1]]) as usize;
                                let s2 = u16::from_le_bytes([lit_payload[lp + 2], lit_payload[lp + 3]]) as usize;
                                let s3 = u16::from_le_bytes([lit_payload[lp + 4], lit_payload[lp + 5]]) as usize;
                                lp += 6;
                                if lp + s1 + s2 + s3 > lit_payload.len() {
                                    return Err(ERR_INVALID);
                                }
                                let s4 = lit_payload.len() - (lp + s1 + s2 + s3);
                                let seg_len = (regen_size + 3) / 4;
                                let stream_lens = [s1, s2, s3, s4];
                                let mut sp = lp;
                                let mut op = 0usize;
                                for k in 0..4 {
                                    let out_chunk_len = if k < 3 {
                                        seg_len.min(regen_size.saturating_sub(op))
                                    } else {
                                        regen_size.saturating_sub(op)
                                    };
                                    decode_huff_stream(
                                        &lit_payload[sp..sp + stream_lens[k]],
                                        &tbl,
                                        &mut out_lits[op..op + out_chunk_len],
                                    )
                                    .ok_or(ERR_INVALID)?;
                                    sp += stream_lens[k];
                                    op += out_chunk_len;
                                }
                            }
                            out_lits
                        }
                        _ => return Err(ERR_INVALID),
                    };

                    // Sequences section
                    if bp >= block.len() {
                        return Err(ERR_INVALID);
                    }
                    let seq0 = block[bp];
                    bp += 1;
                    let num_seq = if seq0 == 0 {
                        0usize
                    } else if seq0 < 128 {
                        seq0 as usize
                    } else if seq0 < 255 {
                        if bp >= block.len() {
                            return Err(ERR_INVALID);
                        }
                        let v = (((seq0 as usize) - 128) << 8) + (block[bp] as usize);
                        bp += 1;
                        v
                    } else {
                        if bp + 2 > block.len() {
                            return Err(ERR_INVALID);
                        }
                        let v = (u16::from_le_bytes([block[bp], block[bp + 1]]) as usize) + 0x7f00;
                        bp += 2;
                        v
                    };

                    if num_seq == 0 {
                        if bp != block.len() {
                            return Err(ERR_INVALID);
                        }
                        if out_pos + literals.len() > dst.len() {
                            return Err(ERR_DST_TOO_SMALL);
                        }
                        dst[out_pos..out_pos + literals.len()].copy_from_slice(&literals);
                        out_pos += literals.len();
                    } else {
                        if bp >= block.len() {
                            return Err(ERR_INVALID);
                        }
                        let modes = block[bp];
                        bp += 1;
                        if (modes & 3) != 0 {
                            return Err(ERR_INVALID);
                        }
                        let ll_mode = (modes >> 6) & 3;
                        let of_mode = (modes >> 4) & 3;
                        let ml_mode = (modes >> 2) & 3;

                        let ll_tbl = match ll_mode {
                            0 => build_fse_table(&LL_DEFAULT_NORM, 6).ok_or(ERR_INVALID)?,
                            1 => {
                                if bp >= block.len() {
                                    return Err(ERR_INVALID);
                                }
                                let sym = block[bp];
                                bp += 1;
                                build_rle_fse_table(sym)
                            }
                            2 => {
                                let (t, used) =
                                    read_fse_norm(&block[bp..], 35, 9).ok_or(ERR_INVALID)?;
                                bp += used;
                                t
                            }
                            _ => ll_prev.clone().ok_or(ERR_INVALID)?,
                        };
                        ll_prev = Some(ll_tbl.clone());

                        let of_tbl = match of_mode {
                            0 => build_fse_table(&OF_DEFAULT_NORM, 5).ok_or(ERR_INVALID)?,
                            1 => {
                                if bp >= block.len() {
                                    return Err(ERR_INVALID);
                                }
                                let sym = block[bp];
                                bp += 1;
                                build_rle_fse_table(sym)
                            }
                            2 => {
                                let (t, used) =
                                    read_fse_norm(&block[bp..], 31, 8).ok_or(ERR_INVALID)?;
                                bp += used;
                                t
                            }
                            _ => of_prev.clone().ok_or(ERR_INVALID)?,
                        };
                        of_prev = Some(of_tbl.clone());

                        let ml_tbl = match ml_mode {
                            0 => build_fse_table(&ML_DEFAULT_NORM, 6).ok_or(ERR_INVALID)?,
                            1 => {
                                if bp >= block.len() {
                                    return Err(ERR_INVALID);
                                }
                                let sym = block[bp];
                                bp += 1;
                                build_rle_fse_table(sym)
                            }
                            2 => {
                                let (t, used) =
                                    read_fse_norm(&block[bp..], 52, 9).ok_or(ERR_INVALID)?;
                                bp += used;
                                t
                            }
                            _ => ml_prev.clone().ok_or(ERR_INVALID)?,
                        };
                        ml_prev = Some(ml_tbl.clone());

                        let mut rbr =
                            ReverseBitReader::new(&block[bp..]).ok_or(ERR_INVALID)?;
                        let mut ll_state = if ll_tbl.acc_log > 0 {
                            rbr.read_bits(ll_tbl.acc_log).ok_or(ERR_INVALID)? as usize
                        } else {
                            0usize
                        };
                        let mut of_state = if of_tbl.acc_log > 0 {
                            rbr.read_bits(of_tbl.acc_log).ok_or(ERR_INVALID)? as usize
                        } else {
                            0usize
                        };
                        let mut ml_state = if ml_tbl.acc_log > 0 {
                            rbr.read_bits(ml_tbl.acc_log).ok_or(ERR_INVALID)? as usize
                        } else {
                            0usize
                        };

                        let mut lit_cursor = 0usize;
                        for seq_idx in 0..num_seq {
                            let of_entry = of_tbl.entries[of_state];
                            let ml_entry = ml_tbl.entries[ml_state];
                            let ll_entry = ll_tbl.entries[ll_state];

                            let of_code = of_entry.symbol;
                            let ml_code = ml_entry.symbol as usize;
                            let ll_code = ll_entry.symbol as usize;
                            if ml_code >= ML_BASE.len()
                                || ll_code >= LL_BASE.len()
                                || of_code > 31
                            {
                                return Err(ERR_INVALID);
                            }

                            let of_extra = rbr.read_bits(of_code).ok_or(ERR_INVALID)?;
                            let raw_offset = ((1u32 << of_code) + of_extra) as usize;

                            let ml_extra =
                                rbr.read_bits(ML_BITS[ml_code]).ok_or(ERR_INVALID)?;
                            let match_len = (ML_BASE[ml_code] + ml_extra) as usize;

                            let ll_extra =
                                rbr.read_bits(LL_BITS[ll_code]).ok_or(ERR_INVALID)?;
                            let lit_len = (LL_BASE[ll_code] + ll_extra) as usize;

                            if seq_idx + 1 < num_seq {
                                if ll_tbl.acc_log > 0 {
                                    ll_state = (ll_entry.base_state as usize)
                                        + (rbr.read_bits(ll_entry.num_bits).ok_or(ERR_INVALID)?
                                            as usize);
                                }
                                if ml_tbl.acc_log > 0 {
                                    ml_state = (ml_entry.base_state as usize)
                                        + (rbr.read_bits(ml_entry.num_bits).ok_or(ERR_INVALID)?
                                            as usize);
                                }
                                if of_tbl.acc_log > 0 {
                                    of_state = (of_entry.base_state as usize)
                                        + (rbr.read_bits(of_entry.num_bits).ok_or(ERR_INVALID)?
                                            as usize);
                                }
                            }

                            let actual_offset = if raw_offset > 3 {
                                let off = raw_offset - 3;
                                rep[2] = rep[1];
                                rep[1] = rep[0];
                                rep[0] = off;
                                off
                            } else {
                                let idx = if lit_len == 0 {
                                    raw_offset
                                } else {
                                    raw_offset - 1
                                };
                                let off = if idx == 3 {
                                    if rep[0] <= 1 {
                                        return Err(ERR_INVALID);
                                    }
                                    rep[0] - 1
                                } else {
                                    rep[idx]
                                };
                                if idx == 1 {
                                    rep[1] = rep[0];
                                    rep[0] = off;
                                } else if idx == 2 {
                                    rep[2] = rep[1];
                                    rep[1] = rep[0];
                                    rep[0] = off;
                                } else if idx == 3 {
                                    rep[2] = rep[1];
                                    rep[1] = rep[0];
                                    rep[0] = off;
                                }
                                off
                            };

                            if lit_cursor + lit_len > literals.len() {
                                return Err(ERR_INVALID);
                            }
                            if out_pos + lit_len + match_len > dst.len() {
                                return Err(ERR_DST_TOO_SMALL);
                            }
                            dst[out_pos..out_pos + lit_len].copy_from_slice(
                                &literals[lit_cursor..lit_cursor + lit_len],
                            );
                            lit_cursor += lit_len;
                            out_pos += lit_len;

                            if actual_offset == 0 || actual_offset > out_pos {
                                return Err(ERR_INVALID);
                            }
                            let match_start = out_pos - actual_offset;
                            for m in 0..match_len {
                                dst[out_pos + m] = dst[match_start + m];
                            }
                            out_pos += match_len;
                        }

                        if rbr.bits_remaining() != 0 {
                            return Err(ERR_INVALID);
                        }

                        let tail_lits = literals.len() - lit_cursor;
                        if out_pos + tail_lits > dst.len() {
                            return Err(ERR_DST_TOO_SMALL);
                        }
                        dst[out_pos..out_pos + tail_lits]
                            .copy_from_slice(&literals[lit_cursor..]);
                        out_pos += tail_lits;
                    }
                }
                _ => return Err(ERR_INVALID),
            }

            if last_block {
                break;
            }
        }

        if let Some(expected_fcs) = fcs {
            if out_pos - frame_out_start != expected_fcs {
                return Err(ERR_INVALID);
            }
        }

        if has_checksum {
            if pos + 4 > src.len() {
                return Err(ERR_INVALID);
            }
            let expected_chk = u32::from_le_bytes([
                src[pos],
                src[pos + 1],
                src[pos + 2],
                src[pos + 3],
            ]);
            let actual_chk = xxh64_seed0(&dst[frame_out_start..out_pos]) as u32;
            if actual_chk != expected_chk {
                return Err(ERR_INVALID);
            }
            pos += 4;
        }
    }

    Ok(out_pos)
}

/// Probe the declared `Frame_Content_Size` of a single Zstandard frame.
/// Returns `0xFFFF_FFFF` when unknown (streaming header) or invalid.
#[wasm_bindgen]
pub unsafe fn zstd_frame_content_size(src_ptr: *const u8, src_len: u32) -> u32 {
    if src_ptr.is_null() || src_len < 5 {
        return ERR_INVALID;
    }
    let src = unsafe { core::slice::from_raw_parts(src_ptr, src_len as usize) };
    match parse_frame_header(src) {
        Some((_hdr, Some(sz), _chk)) if sz <= (u32::MAX as usize - 2) => sz as u32,
        _ => ERR_INVALID,
    }
}

/// Decompress one or more concatenated Zstandard frames into `dst_ptr[0..dst_cap]`.
/// Returns:
/// - `0..=0xFFFF_FFFD`: exact decompressed byte count written
/// - `0xFFFF_FFFE`: `dst_cap` was too small (caller should grow buffer and retry)
/// - `0xFFFF_FFFF`: malformed or unsupported Zstandard frame
#[wasm_bindgen]
pub unsafe fn zstd_decompress_into(
    src_ptr: *const u8,
    src_len: u32,
    dst_ptr: *mut u8,
    dst_cap: u32,
) -> u32 {
    if src_len == 0 {
        return 0;
    }
    if src_ptr.is_null() || (dst_cap > 0 && dst_ptr.is_null()) {
        return ERR_INVALID;
    }
    let src = unsafe { core::slice::from_raw_parts(src_ptr, src_len as usize) };
    let dst: &mut [u8] = if dst_cap > 0 {
        unsafe { core::slice::from_raw_parts_mut(dst_ptr, dst_cap as usize) }
    } else {
        &mut []
    };

    match decode_zstd_all(src, dst) {
        Ok(written) => written as u32,
        Err(code) => code,
    }
}
