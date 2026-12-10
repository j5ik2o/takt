// The table of docs/design/redaction-rewrite.md 9, "落ちるべき変異". `quint: false` marks a row the design
// gives no name; its name here is only the patch file name.
export const MUTANTS = [
  { name: 'emitNewOnly', change: '確定の範囲を走査器だけにする', expected: 'P10' },
  { name: 'holdNewOnly', change: '5.3 の 3（shadow の切る位置）を外す', expected: 'P10' },
  { name: 'noResume', change: '強制の切りで ResumeState を引き継がない', expected: 'P10' },
  { name: 'resumeNewOnly', change: '強制の切りの後、凍った読みの carry を空にする', expected: 'P10' },
  { name: 'nextWordNoHold', change: '3.5 の続きの中の改行で切る', expected: 'P10' },
  { name: 'previewStale', change: '読み直さない preview が前の範囲を使い回す', expected: 'P7' },
  { name: 'resumeAtValueStart', change: '強制の切りの後、走査器を open.resume から読む', expected: 'P8' },
  { name: 'heldNoAliveCheck', change: '5.3 の 4 の保留の後、照合の状態を見ずに省く', expected: 'P8' },
  { name: 'valuesDropSkipped', change: '値が最後に読んだときと違う write でも省く', expected: 'P8' },
  { name: 'dropSecondFrozenRead', quint: false, change: 'shadow.start > X の窓で凍った読みの2回目を落とす', expected: 'P10' },
  { name: 'escapeParityInJsonQuote', quint: false, change: '強制の切りの後、\\" の引用でも \\ の連なりを偶奇で数える', expected: 'P8' },
  { name: 'escapeNoCarry', change: '強制の切りの後、\\ の連なりを pending の中だけで数える', expected: 'P8' },
  { name: 'skipHeldPrefix', change: '5.3 の 4 の接頭辞で保留した後も省く', expected: 'P8' },
];
