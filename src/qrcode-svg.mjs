// @ts-check
// 零依赖标准 QR Code（ISO/IEC 18004，Byte 模式，纠错等级 L，支持 Version 1..10 最多 271 字节）
// 用于在离线本地控制台直接渲染微信 iLink 等扫码二维码，不依赖任何第三方包或外网 CDN。

/** GF(256) 指数/对数表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d） */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

/**
 * @param {number} a
 * @param {number} b
 */
function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/**
 * 生成 degree 次 Reed-Solomon 生成多项式系数（首项 1 省略）。
 * @param {number} degree
 * @returns {Uint8Array}
 */
function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly.subarray(1);
}

/**
 * 计算 Reed-Solomon 纠错码字节。
 * @param {Uint8Array} data
 * @param {number} ecLen
 * @returns {Uint8Array}
 */
function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return rem;
}

/**
 * Version 1..10（ECC Level L）规格表：
 * [version, totalDataBytes, ecBytesPerBlock, blockCountGroup1, dataPerBlock1, blockCountGroup2, dataPerBlock2, alignmentCenters]
 * @type {Array<[number, number, number, number, number, number, number, number[]]>}
 */
const VER_L = [
  [1, 19, 7, 1, 19, 0, 0, []],
  [2, 34, 10, 1, 34, 0, 0, [6, 18]],
  [3, 55, 15, 1, 55, 0, 0, [6, 22]],
  [4, 80, 20, 1, 80, 0, 0, [6, 26]],
  [5, 108, 26, 1, 108, 0, 0, [6, 30]],
  [6, 136, 18, 2, 68, 0, 0, [6, 34]],
  [7, 156, 20, 2, 78, 0, 0, [6, 22, 38]],
  [8, 194, 24, 2, 97, 0, 0, [6, 24, 42]],
  [9, 232, 30, 2, 116, 0, 0, [6, 26, 46]],
  [10, 274, 18, 2, 68, 2, 69, [6, 28, 50]],
];

/** Version 7..10 18-bit 版本信息（BCH(18,6)） */
const VERSION_INFO = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

/**
 * 将 UTF-8 文本编码为 QR 矩阵（true=黑块, false=白块）。
 * @param {string} text
 * @returns {{ size: number, version: number, modules: boolean[][] }}
 */
export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  // 选取可容纳 Byte 模式（4bit 模式 + 8/16bit 长度 + 数据）的最小版本
  const spec = VER_L.find(([ver, cap]) => {
    const headerBits = 4 + (ver <= 9 ? 8 : 16);
    return Math.ceil((headerBits + bytes.length * 8) / 8) <= cap;
  });
  if (!spec) {
    throw new Error(`二维码内容过长（${bytes.length} 字节，当前最大支持 271 字节）`);
  }
  const [version, totalDataBytes, ecLen, g1Count, g1Data, g2Count, g2Data, alignCenters] = spec;
  const size = version * 4 + 17;

  // 1. 组装数据码字流（Byte 模式 0100）
  /** @type {number[]} */
  const bits = [];
  const pushBits = (/** @type {number} */ val, /** @type {number} */ len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);
  let padToggle = true;
  while (bits.length < maxBits) {
    pushBits(padToggle ? 0xec : 0x11, 8);
    padToggle = !padToggle;
  }
  const dataCodewords = new Uint8Array(totalDataBytes);
  for (let i = 0; i < totalDataBytes; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b];
    dataCodewords[i] = v;
  }

  // 2. 分块计算 RS 纠错并交错输出最终码字
  /** @type {Uint8Array[]} */
  const dataBlocks = [];
  /** @type {Uint8Array[]} */
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }
  for (let i = 0; i < g2Count; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }
  /** @type {number[]} */
  const finalBytes = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalBytes.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const ec of ecBlocks) finalBytes.push(ec[i]);
  }

  // 3. 初始化矩阵与功能区标记
  const modules = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunc = Array.from({ length: size }, () => Array(size).fill(false));
  const setFunc = (/** @type {number} */ r, /** @type {number} */ c, /** @type {boolean} */ dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark;
      isFunc[r][c] = true;
    }
  };

  // 定位符（3 个角）
  const drawFinder = (/** @type {number} */ r0, /** @type {number} */ c0) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 定时图形
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // 对齐图形（Version >= 2）
  for (const r of alignCenters) {
    for (const c of alignCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // 预留格式信息区 + 暗模块
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version >= 7 版本信息区
  if (version >= 7) {
    const vBits = /** @type {Record<number, number>} */ (VERSION_INFO)[version];
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // 4. 蛇形填充数据位 + 应用 Mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0;
  const totalBits = finalBytes.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((finalBytes[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        if ((r + c) % 2 === 0) dark = !dark;
        modules[r][c] = dark;
      }
    }
  }

  // 5. 写入格式信息（ECC L = 01，Mask 0 = 000 → 5-bit = 01000 → BCH(15,5) ^ 0x5412 = 0x77c4）
  const fmtBits = 0x77c4;
  for (let i = 0; i < 6; i += 1) modules[8][i] = ((fmtBits >>> (14 - i)) & 1) === 1;
  modules[8][7] = ((fmtBits >>> 8) & 1) === 1;
  modules[8][8] = ((fmtBits >>> 7) & 1) === 1;
  modules[7][8] = ((fmtBits >>> 6) & 1) === 1;
  for (let i = 0; i < 6; i += 1) modules[5 - i][8] = ((fmtBits >>> (5 - i)) & 1) === 1;

  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = ((fmtBits >>> i) & 1) === 1;
  for (let i = 0; i < 7; i += 1) modules[size - 7 + i][8] = ((fmtBits >>> (14 - i)) & 1) === 1;

  return { size, version, modules };
}

/**
 * 将文本渲染为可直接内联在网页中的高质量 QR Code SVG 字符串（含 4 模块白边静区）。
 * @param {string} text
 * @returns {string}
 */
export function renderQrSvg(text) {
  const { size, modules } = encodeQrMatrix(text);
  const quiet = 4;
  const full = size + quiet * 2;
  /** @type {string[]} */
  const paths = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="220" height="220" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${paths.join('')}" fill="#000000"/></svg>`;
}
