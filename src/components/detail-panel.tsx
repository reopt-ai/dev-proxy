import React, { useEffect, useRef } from "react";
import { Box, Text } from "ink";
import { useSelected, useSelectedDetail } from "../store.js";
import type { SlimEvent } from "../store.js";
import { createDetailLayout, type DetailRow } from "../utils/detail-layout.js";
import {
  formatTime,
  formatDuration,
  formatSize,
  methodColor,
  statusColor,
  durationColor,
  truncate,
  palette,
} from "../utils/format.js";

const BORDER_ROWS = 2;
const BORDER_COLS = 2;
const PADDING_X = 1;
// summary(3) + marginBottom(1) + separator(1)
const DETAIL_RESERVED = 5;

function renderDetailRow(row: DetailRow, nameMax: number, valueMax: number) {
  switch (row.kind) {
    case "title":
      return (
        <>
          <Text color={row.color} bold>
            {row.text}
          </Text>
          <Text color={palette.muted}> ({row.count})</Text>
        </>
      );
    case "entry":
      return (
        <>
          <Text color={palette.accent}> {truncate(row.name, nameMax)}</Text>
          <Text color={palette.subtle}>{row.separator}</Text>
          <Text color={palette.dim}>{truncate(row.value, valueMax)}</Text>
        </>
      );
    case "note":
      return (
        <Text color={palette.muted} italic>
          {" "}
          {row.text}
        </Text>
      );
    case "blank":
      return <Text> </Text>;
  }
}

function PanelEmpty({ active, height }: { active: boolean; height: number }) {
  return (
    <Box
      width="50%"
      height={height}
      flexDirection="column"
      borderStyle="double"
      borderColor={active ? palette.accent : palette.border}
      paddingX={1}
      paddingY={1}
    >
      <Text color={palette.brand} bold>
        INSPECTOR
      </Text>
      <Text color={palette.muted} italic>
        {"\u25CB"} Select a request to inspect
      </Text>
    </Box>
  );
}

function HttpSummary({
  event,
  urlMax,
  targetMax,
}: {
  event: SlimEvent & { type: "http" };
  urlMax: number;
  targetMax: number;
}) {
  const sColor = event.error ? palette.error : statusColor(event.statusCode);
  const status = event.error
    ? `ERR ${event.error}`
    : String(event.statusCode ?? "\u2022\u2022\u2022");

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box gap={1}>
        <Text color={palette.brand} bold>
          INSPECT
        </Text>
        <Text color={palette.subtle}>{"\u2022"}</Text>
        <Text color={methodColor(event.method)} bold>
          {event.method}
        </Text>
        <Text color={palette.text} bold>
          {truncate(event.url, urlMax)}
        </Text>
      </Box>
      <Box gap={1} marginTop={0}>
        <Text color={palette.dim}>{formatTime(event.timestamp)}</Text>
        <Text color={sColor} bold>
          {status}
        </Text>
        <Text color={durationColor(event.duration)}>
          {formatDuration(event.duration)}
        </Text>
        {event.responseSize !== undefined && (
          <Text color={palette.dim}>{formatSize(event.responseSize)}</Text>
        )}
      </Box>
      <Box>
        <Text color={palette.muted}>{event.host}</Text>
        <Text color={palette.subtle}> {"\u2192"} </Text>
        <Text color={palette.dim}>{truncate(event.target, targetMax)}</Text>
      </Box>
    </Box>
  );
}

function WsSummary({
  event,
  urlMax,
  targetMax,
}: {
  event: SlimEvent & { type: "ws" };
  urlMax: number;
  targetMax: number;
}) {
  const wsStatusColor =
    event.wsStatus === "open"
      ? palette.success
      : event.wsStatus === "error"
        ? palette.error
        : palette.dim;
  const wsStatusText = event.wsStatus.toUpperCase();

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box gap={1}>
        <Text color={palette.brand} bold>
          INSPECT
        </Text>
        <Text color={palette.subtle}>{"\u2022"}</Text>
        <Text color={palette.ws} bold>
          WS
        </Text>
        <Text color={palette.text} bold>
          {truncate(event.url, urlMax)}
        </Text>
      </Box>
      <Box gap={1} marginTop={0}>
        <Text color={palette.dim}>{formatTime(event.timestamp)}</Text>
        <Text color={wsStatusColor} bold>
          {wsStatusText}
        </Text>
        <Text color={durationColor(event.duration)}>
          {formatDuration(event.duration)}
        </Text>
      </Box>
      <Box>
        <Text color={palette.muted}>{event.host}</Text>
        <Text color={palette.subtle}> {"\u2192"} </Text>
        <Text color={palette.dim}>{truncate(event.target, targetMax)}</Text>
      </Box>
      {event.error && (
        <Box>
          <Text color={palette.error}>{truncate(event.error, urlMax)}</Text>
        </Box>
      )}
    </Box>
  );
}

interface DetailPanelProps {
  termSize: { rows: number; cols: number };
  scrollOffset: number;
  onScrollChange: (fn: (prev: number) => number) => void;
  onSelectionChange: () => void;
  active: boolean;
}

export function DetailPanel({
  termSize,
  scrollOffset,
  onScrollChange,
  onSelectionChange,
  active,
}: DetailPanelProps) {
  const event = useSelected();
  const detail = useSelectedDetail();
  const panelWidth = Math.max(20, Math.floor(termSize.cols / 2));
  const panelHeight = Math.max(4, termSize.rows);
  const innerWidth = Math.max(12, panelWidth - BORDER_COLS - PADDING_X * 2);
  const innerHeight = Math.max(1, panelHeight - BORDER_ROWS);
  const nameMax = Math.max(8, Math.floor(innerWidth * 0.3));
  const valueMax = Math.max(12, innerWidth - nameMax - 4);
  const urlMax = Math.max(16, innerWidth - 10);
  const targetMax = Math.max(16, innerWidth - 6);
  const separatorWidth = Math.max(1, innerWidth - 1);

  // Reset scroll when selection changes
  const prevEventIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (event?.id !== prevEventIdRef.current) {
      prevEventIdRef.current = event?.id;
      onSelectionChange();
    }
  }, [event?.id, onSelectionChange]);

  const availableRows = Math.max(1, innerHeight - DETAIL_RESERVED);
  const isWs = event?.type === "ws";
  const layout = React.useMemo(
    () => (detail && !isWs ? createDetailLayout(detail) : null),
    [detail, isWs],
  );
  const maxScroll = Math.max(0, (layout?.totalLines ?? 1) - availableRows);
  const clampedOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
  const lines = React.useMemo(() => {
    if (!layout) {
      return (
        <Box>
          <Text color={palette.muted} italic>
            {isWs
              ? "(WebSocket — no headers/body captured)"
              : "Detail expired (only last 50 requests retained)"}
          </Text>
        </Box>
      );
    }
    return layout
      .visibleRows(clampedOffset, availableRows)
      .map((row, i) => (
        <Box key={clampedOffset + i}>{renderDetailRow(row, nameMax, valueMax)}</Box>
      ));
  }, [layout, isWs, clampedOffset, availableRows, nameMax, valueMax]);

  // Sync clamped value back to parent after paint (avoids flicker from render-time setState)
  useEffect(() => {
    if (scrollOffset > maxScroll) {
      onScrollChange(() => maxScroll);
    }
  }, [scrollOffset, maxScroll, onScrollChange]);

  if (!event) return <PanelEmpty active={active} height={panelHeight} />;

  return (
    <Box
      width="50%"
      height={panelHeight}
      flexDirection="column"
      borderStyle="double"
      borderColor={active ? palette.accent : palette.border}
      paddingX={PADDING_X}
    >
      {/* Request summary (fixed) */}
      {event.type === "ws" ? (
        <WsSummary event={event} urlMax={urlMax} targetMax={targetMax} />
      ) : (
        <HttpSummary event={event} urlMax={urlMax} targetMax={targetMax} />
      )}

      {/* Separator */}
      <Text color={palette.subtle}>{"─".repeat(separatorWidth)}</Text>

      {/* Scrollable detail lines */}
      <Box height={availableRows} flexDirection="column">
        {lines}
      </Box>
    </Box>
  );
}
