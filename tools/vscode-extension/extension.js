'use strict';

/**
 * WorkDaddy VS Code 扩展入口。
 *
 * 只作为本地总控（scripts/manager.js，127.0.0.1:47840）的薄客户端：
 * 读取共享根 .manager-api-token 后调用总控 API 展示四端账号/积分，触发
 * CodeBuddy CLI 账号切换与轮换。账号切换本身仍由总控/引擎完成，
 * 扩展不直接读写任何凭据文件。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function sharedDataRoot() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    return appData ? path.join(appData, 'WorkDaddy') : null;
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'WorkDaddy');
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? path.join(xdg, 'WorkDaddy') : path.join(os.homedir(), '.config', 'WorkDaddy');
}

function managerToken() {
  const root = sharedDataRoot();
  if (!root) return '';
  try { return fs.readFileSync(path.join(root, '.manager-api-token'), 'utf8').trim(); } catch (_) { return ''; }
}

async function managerApi(apiPath, options = {}) {
  const token = managerToken();
  if (!token) throw new Error('未找到总控令牌；请先启动 WorkDaddy 独立版（总控）');
  const response = await fetch(`http://127.0.0.1:47840${apiPath}`, {
    ...options,
    headers: { 'X-Manager-Token': token, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `总控返回 ${response.status}`);
  return data;
}

function activate(context) {
  const vscode = require('vscode');

  context.subscriptions.push(vscode.commands.registerCommand('workdaddy.showAccounts', async () => {
    try {
      const summary = await managerApi('/api/credits/summary');
      const lines = [];
      for (const profile of summary.profiles) {
        if (profile.error && !profile.accounts.length) { lines.push(`${profile.profileName}: ${profile.error}`); continue; }
        for (const account of profile.accounts) {
          const credits = account.unlimited ? '不限量' : (account.unavailable ? '不可用' : String(account.credits ?? '—'));
          lines.push(`${profile.profileName} · ${account.name || account.uid} · 积分 ${credits}`);
        }
      }
      await vscode.window.showInformationMessage(
        lines.length ? `WorkDaddy 积分合计 ${summary.totals.credits}（${lines.join('；')}）` : 'WorkDaddy：暂无账号数据',
        { modal: false });
    } catch (error) {
      vscode.window.showErrorMessage('WorkDaddy: ' + (error && error.message || error));
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('workdaddy.switchCliAccount', async () => {
    try {
      const data = await managerApi('/api/cli/accounts?sourceId=codebuddy-cn');
      if (!data.accounts || !data.accounts.length) {
        vscode.window.showInformationMessage('WorkDaddy：暂无可切换的 CodeBuddy CLI 账号');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        data.accounts.map((a) => ({ label: a.nickname || a.uid, description: a.uid })),
        { placeHolder: '选择要切换的 CodeBuddy CLI 账号' });
      if (!picked) return;
      const result = await managerApi('/api/engines/codebuddy-cn/cli-switch', {
        method: 'POST',
        body: JSON.stringify({ uid: picked.description }),
      });
      vscode.window.showInformationMessage(result.switched ? `WorkDaddy：已切换 CLI 账号 ${picked.description}` : 'WorkDaddy：已是该账号（无需变更）');
    } catch (error) {
      vscode.window.showErrorMessage('WorkDaddy: ' + (error && error.message || error));
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('workdaddy.rotateCli', async () => {
    try {
      const result = await managerApi('/api/cli/rotation/run', { method: 'POST', body: '{}' });
      if (result.decision && result.decision.action === 'switch') {
        vscode.window.showInformationMessage(`WorkDaddy：已轮换 CLI 账号到 ${result.decision.targetUid}`);
      } else {
        vscode.window.showInformationMessage(`WorkDaddy：本轮不轮换（${(result.decision && result.decision.reason) || result.error || ''}）`);
      }
    } catch (error) {
      vscode.window.showErrorMessage('WorkDaddy: ' + (error && error.message || error));
    }
  }));
}

function deactivate() {}

module.exports = { activate, deactivate };
