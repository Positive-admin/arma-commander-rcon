import React, { useEffect, useRef, useState } from 'react';
import type { BanRecord, Player, PlayerDossier } from '../types/arma';

/**
 * Smooth numeric counter (Animated Number Ticker) for online players, FPS, and ping.
 */
export const AnimatedNumber: React.FC<{
  value: number;
  className?: string;
  durationMs?: number;
}> = ({ value, className = '', durationMs = 380 }) => {
  const safeTarget = Number.isFinite(value) ? Math.round(value) : 0;
  const [displayed, setDisplayed] = useState(safeTarget);
  const prevRef = useRef(safeTarget);

  useEffect(() => {
    const startVal = prevRef.current;
    if (startVal === safeTarget) return;
    let rafId = 0;
    const startTime = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - startTime) / Math.max(80, durationMs));
      const eased = 1 - Math.pow(1 - progress, 3);
      const next = Math.round(startVal + (safeTarget - startVal) * eased);
      setDisplayed(next);
      if (progress < 1) {
        rafId = requestAnimationFrame(tick);
      } else {
        prevRef.current = safeTarget;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [safeTarget, durationMs]);

  return <span className={className}>{displayed}</span>;
};

/**
 * Compact live SVG sparkline showing server online trend over recent hours.
 */
export const ServerSparkline: React.FC<{
  values: number[];
  maxValue?: number;
  color?: string;
  height?: number;
  width?: number;
  className?: string;
}> = ({
  values,
  maxValue,
  color = '#10b981',
  height = 18,
  width = 88,
  className = '',
}) => {
  if (!values || values.length < 2) return null;
  const maxVal = Math.max(1, maxValue || 0, ...values);
  const stepX = width / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => {
    const x = Number((i * stepX).toFixed(1));
    const ratio = Math.max(0, Math.min(1, v / maxVal));
    const y = Number((height - 2 - ratio * (height - 4)).toFixed(1));
    return `${x},${y}`;
  });
  const linePoints = pts.join(' ');
  const areaPoints = `0,${height} ${linePoints} ${width},${height}`;
  const gradId = `spk-${color.replace(/[^a-z0-9]/gi, '')}-${values.length}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className={`overflow-visible shrink-0 ${className}`}
      style={{ width, height }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <polygon points={areaPoints} fill={`url(#${gradId})`} />
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={linePoints}
      />
    </svg>
  );
};

/**
 * Color-coded FPS degradation badge for servers.
 */
export const FpsHealthBadge: React.FC<{
  fps?: number;
  compact?: boolean;
}> = ({ fps, compact = false }) => {
  const val = Number(fps || 0);
  if (!Number.isFinite(val) || val <= 0) return null;
  const isCritical = val < 15;
  const isWarning = val >= 15 && val < 24;
  const colorCls = isCritical
    ? 'bg-rose-500/20 text-rose-300 border-rose-500/45'
    : isWarning
    ? 'bg-amber-500/20 text-amber-300 border-amber-500/45'
    : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';

  return (
    <span
      className={`inline-flex items-center gap-1 rounded border font-mono font-bold ${
        compact ? 'px-1 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
      } ${colorCls}`}
      title={
        isCritical
          ? `Критическая просадка FPS сервера (${val} FPS)`
          : isWarning
          ? `Снижение FPS сервера (${val} FPS)`
          : `Стабильный FPS сервера (${val} FPS)`
      }
    >
      {isCritical ? '⚠' : isWarning ? '⚡' : ''}
      <AnimatedNumber value={val} />
      <span>fps</span>
    </span>
  );
};

export interface PlayerRiskAlert {
  level: 'high' | 'medium' | 'info';
  kind: 'banned_ip' | 'twink_ip' | 'nick_changed';
  label: string;
  details: string;
  linkedNicks: string[];
}

/**
 * Smart Radar: detects twink accounts (shared IP with banned/other GUIDs) and sudden nickname changes.
 */
export function analyzePlayerRisk(
  player: Player,
  bans: BanRecord[],
  dossiers: PlayerDossier[]
): PlayerRiskAlert | null {
  const guid = String(player.guid || '').trim().toLowerCase();
  const ip = String(player.ipAddress || '').trim();
  const nick = String(player.name || '').trim();

  if (ip && ip !== '—' && ip !== '0.0.0.0') {
    const bannedSameIp = bans.find((b) => {
      const bIp = String(b.targetIp || '').trim();
      const bGuid = String(b.targetGuid || '').trim().toLowerCase();
      return bIp === ip && (!guid || (bGuid && bGuid !== guid));
    });
    if (bannedSameIp) {
      return {
        level: 'high',
        kind: 'banned_ip',
        label: 'ТВИНК (БАН ПО IP)',
        details: `Совпадение IP (${ip}) с забаненным игроком «${bannedSameIp.playerName}» (${bannedSameIp.reason})`,
        linkedNicks: [bannedSameIp.playerName],
      };
    }

    const otherDossiersSameIp = dossiers.filter((d) => {
      const dGuid = String(d.playerGuid || '').trim().toLowerCase();
      if (guid && dGuid === guid) return false;
      const ips = [
        d.lastIp,
        ...((d.allIps || []) as any[]).map((x) => (typeof x === 'string' ? x : x?.ip || '')),
      ].filter(Boolean);
      return ips.includes(ip);
    });
    if (otherDossiersSameIp.length > 0) {
      const names = Array.from(
        new Set(otherDossiersSameIp.map((d) => d.currentNickname).filter(Boolean))
      ).slice(0, 4);
      const hasBanOnTwink = otherDossiersSameIp.some((d) => (d.totalBans || 0) > 0);
      return {
        level: hasBanOnTwink ? 'high' : 'medium',
        kind: 'twink_ip',
        label: hasBanOnTwink ? 'ТВИНК С БАНАМИ' : `ТВИНК (${otherDossiersSameIp.length})`,
        details: `На этом IP (${ip}) также играли: ${names.join(', ')}`,
        linkedNicks: names,
      };
    }
  }

  // Check if player changed nickname from primary dossier name
  if (guid) {
    const ownDossier = dossiers.find(
      (d) => String(d.playerGuid || '').trim().toLowerCase() === guid
    );
    if (ownDossier && ownDossier.currentNickname && nick) {
      const prevNicks: string[] = ((ownDossier.allNicknames || []) as any[])
        .map((n) => (typeof n === 'string' ? n : String(n?.name || '')))
        .filter((n) => n && n.toLowerCase() !== nick.toLowerCase());
      if (
        ownDossier.currentNickname.toLowerCase() !== nick.toLowerCase() &&
        prevNicks.length > 0
      ) {
        return {
          level: 'info',
          kind: 'nick_changed',
          label: 'СМЕНА НИКА',
          details: `Ранее играл под никами: ${prevNicks.slice(0, 4).join(', ')}`,
          linkedNicks: prevNicks.slice(0, 4),
        };
      }
    }
  }

  return null;
}

/**
 * Checks whether a chat message matches any admin Watchlist trigger keyword.
 */
export function findWatchlistMatch(
  text: string,
  keywords: string[],
  adminNickname?: string
): string | null {
  const hay = String(text || '').toLowerCase();
  if (!hay) return null;
  const list = [...(keywords || [])];
  if (adminNickname && adminNickname.trim().length >= 3) {
    list.push(adminNickname.trim());
  }
  for (const raw of list) {
    const kw = String(raw || '').trim().toLowerCase();
    if (kw.length >= 2 && hay.includes(kw)) {
      return raw.trim();
    }
  }
  return null;
}
