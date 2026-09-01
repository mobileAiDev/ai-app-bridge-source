'use strict';

function canonicalizeTargetArgs(command, args = {}) {
  const normalized = { ...args };
  const name = String(command || '');
  if (name.startsWith('web-') && targetPart(normalized.targetId).trim() === '') {
    normalized.targetId = 'main';
  }
  if (name.startsWith('ios-')) {
    const runtimeUrl = targetPart(normalized.runtimeUrl).trim();
    if (runtimeUrl) {
      normalized.runtimeUrl = runtimeUrl.replace(/\/+$/, '');
    } else {
      delete normalized.runtimeUrl;
    }
  }
  return normalized;
}

function canonicalTargetFor(command, args = {}) {
  const name = String(command || '');
  const normalized = canonicalizeTargetArgs(name, args);

  if (name === 'logcat' && String(normalized.deviceLogScope || '').toLowerCase() === 'device') {
    const serial = targetPart(normalized.serial);
    return {
      kind: 'android-device',
      key: identityKey('android-device', serial, ''),
      serial,
    };
  }

  if (name.startsWith('ios-')) {
    const deviceId = targetPart(normalized.deviceId);
    const bundleId = targetPart(normalized.bundleId);
    const runtimeUrl = targetPart(normalized.runtimeUrl);
    return {
      kind: 'ios',
      key: bundleId
        ? identityKey('ios', deviceId, bundleId)
        : identityKey('ios', deviceId, '', runtimeUrl),
      deviceId,
      bundleId,
      ...(runtimeUrl ? { runtimeUrl } : {}),
    };
  }

  if (name.startsWith('web-')) {
    const sessionId = targetPart(normalized.sessionId);
    const targetId = targetPart(normalized.targetId);
    return {
      kind: 'web',
      key: identityKey('web', sessionId, targetId),
      sessionId,
      targetId,
    };
  }

  const serial = targetPart(normalized.serial);
  const packageName = targetPart(normalized.packageName);
  const port = targetPart(normalized.port);
  return {
    kind: 'android',
    key: packageName
      ? identityKey('android', serial, packageName)
      : identityKey('android', serial, '', port),
    serial,
    packageName,
    ...(!packageName && port ? { port } : {}),
  };
}

function identityKey(kind, ...parts) {
  return `${kind}:${JSON.stringify(parts)}`;
}

function targetPart(value) {
  return value === undefined || value === null ? '' : String(value);
}

module.exports = {
  canonicalTargetFor,
  canonicalizeTargetArgs,
};
