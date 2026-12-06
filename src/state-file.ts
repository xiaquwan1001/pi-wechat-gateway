/**
 * 状态/队列 JSON 的统一落盘口径：**目录 0700、文件 0600**（别再各写一份）。
 *
 * 这些文件里有完整聊天正文（outbox / working / pending / inbox-queue / sync / pending-reply…），
 * 裸 `writeFileSync` 走的是 0666 & ~umask（常见 0644）＝ 同机其它用户能读；此前只有凭据是 0600。
 * 权限只对**新建**生效：已经躺在磁盘上的 0644 老文件不会被这里悄悄 chmod（不擅自改用户数据）。
 */
import fs from "node:fs";
import path from "node:path";

export const STATE_DIR_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;

/** 建状态目录（0700）。递归建出来的父目录同样按此 mode（只对新建的目录生效）。 */
export function ensureStateDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: STATE_DIR_MODE });
}

/**
 * 原子写一个状态 JSON：父目录 0700、tmp 文件 0600、再 rename 覆盖目标。
 * 失败照旧抛给调用方 —— 各调用点现有的「吞掉 / 往上抛」取舍不在这里改。
 */
export function writeStateJson(file: string, value: unknown): void {
	ensureStateDir(path.dirname(file));
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: STATE_FILE_MODE });
	fs.renameSync(tmp, file);
}
