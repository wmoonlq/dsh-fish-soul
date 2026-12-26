/** 抖音视频只读关键词搜索桥（调用旧 douyin-mcp 的 video_search_json.py）；可替换为任意返回同结构的搜索实现。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);

export async function searchVideos(keyword) {
	const py = process.env.DOUYIN_MCP_PYTHON || join(process.env.LOCALAPPDATA || '', 'agent-runtime', 'python', 'python.exe');
	const mcpDir = process.env.DOUYIN_MCP_DIR || 'E:\\AICoding\\tool\\douyin-mcp';
	const script = join(mcpDir, 'scripts', 'video_search_json.py');
	if (!existsSync(py) || !existsSync(script)) return { ok: false, error: '视频搜索组件找不到' };
	try {
		const { stdout } = await execFileAsync(py, [script, keyword, '6'], {
			timeout: 25000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024,
			env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
		});
		const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
		const parsed = JSON.parse(lines.length ? lines[lines.length - 1] : '{}');
		return parsed && parsed.ok === true ? parsed : { ok: false, error: String(parsed?.error ?? '搜索失败') };
	} catch (error) {
		return { ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 120) };
	}
}
