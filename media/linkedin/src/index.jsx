import React from "react";
import {
  AbsoluteFill,
  Composition,
  Img,
  registerRoot,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  GitPullRequest,
  Layers,
  Workflow,
  Clock3,
  SquareTerminal,
  Check,
  X,
  GitBranch,
  CornerDownLeft,
  ArrowUpRight,
  UserRoundCheck,
} from "lucide-react";
import { story } from "./story";

const honey = "#ffbc51",
  paper = "#f9f5ed",
  green = "#8adeae",
  muted = "#abaeaf";
const icons = [GitPullRequest, Layers, Workflow, Clock3, SquareTerminal];
const logos = ["claude", "codex", "cursor"];
const pos = (left, top, width, height) => ({
  position: "absolute",
  left,
  top,
  width,
  height,
});
const center = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};
const mono = {
  fontFamily: "GeistMono",
  fontWeight: 500,
  letterSpacing: "0.01em",
};
const clamp = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x));
const appear = (x, dy = 40) => ({
  opacity: ease(x),
  transform: "translateY(" + dy * (1 - ease(x)) + "px)",
});
const panel = {
  border: "2px solid #454648",
  borderRadius: 32,
  background: "#191a1e",
};
const ramp = (t, start, duration) => ease((t - start) / duration);
const text = { fontWeight: 570, letterSpacing: "-0.052em", lineHeight: 1.04 };

function Brand({ y, w }) {
  return (
    <Img
      src={staticFile("brand.jpeg")}
      style={{
        ...pos(540 - w * 0.79, y - (w * 0.79) / 3, w * 1.58, (w * 1.58) / 3),
        maskImage:
          "radial-gradient(ellipse closest-side, black 68%, transparent 100%)",
        mixBlendMode: "lighten",
      }}
    />
  );
}

function Intro({ t, copy }) {
  const typed = clamp((t - 0.45) / 1.1);
  return (
    <AbsoluteFill
      style={{
        opacity: 1 - ramp(t, 2.8, 0.42),
        transform: "translateY(" + -75 * ramp(t, 2.8, 0.5) + "px)",
      }}
    >
      <div
        style={{
          ...pos(80, 218, 920, 74),
          ...mono,
          fontSize: 32,
          display: "flex",
          alignItems: "center",
          gap: 20,
          color: honey,
        }}
      >
        <GitBranch size={40} />
        {copy.chapters[0]}
        <span style={{ flex: 1, height: 2, background: "#55524e" }} />
        FAILED
        <X strokeWidth={2.4} size={43} />
      </div>
      <div style={{ ...pos(72, 371, 960), ...text, fontSize: 120 }}>
        {copy.question.map((line, i) => (
          <div
            key={i}
            style={{
              color: i ? honey : paper,
              transform: "translateY(" + 14 * (1 - ramp(t, 0, 0.4)) + "px)",
            }}
          >
            {line}
          </div>
        ))}
      </div>
      <div
        style={{
          ...pos(78, 772, 924, 292),
          ...panel,
          ...appear((t - 0.25) / 0.32),
          padding: "55px 60px",
          fontSize: 65,
          ...text,
          lineHeight: 1.25,
        }}
      >
        {copy.prompt.map((line, i) => (
          <div
            key={i}
            style={{
              clipPath:
                "inset(0 " + 100 * (1 - clamp(typed * 2 - i)) + "% 0 0)",
            }}
          >
            {line}
          </div>
        ))}
        <div
          style={{
            ...pos(800, 175, 78, 78),
            ...center,
            ...appear((t - 1.6) / 0.28, 14),
            borderRadius: 21,
            background: honey,
            color: "#151413",
            transform:
              "scale(" +
              (1 - 0.16 * Math.sin(Math.PI * clamp((t - 2.55) / 0.3))) +
              ")",
          }}
        >
          <CornerDownLeft size={42} />
        </div>
      </div>
    </AbsoluteFill>
  );
}

function Wire({ x, top, progress, pulse }) {
  const a = top ? x : 540,
    b = top ? 540 : x,
    y = top ? 290 : 592,
    end = top ? 393 : 704,
    mid = (y + end) / 2;
  const sign = Math.sign(b - a),
    r = sign * 24;
  const path =
    sign === 0
      ? "M540 " + y + " V" + end
      : "M" +
        a +
        " " +
        y +
        " V" +
        (mid - 24) +
        " q0 24 " +
        r +
        " 24 H" +
        (b - r) +
        " q" +
        r +
        " 0 " +
        r +
        " 24 V" +
        end;
  return (
    <g fill="none" strokeWidth={3}>
      <path
        d={path}
        pathLength="1"
        stroke="#626263"
        strokeDasharray={progress + " 1"}
      />
      {pulse > 0 && pulse < 1 && (
        <path
          d={path}
          pathLength="1"
          stroke={honey}
          strokeWidth={9}
          strokeLinecap="round"
          strokeDasharray="0.22 1.1"
          strokeDashoffset={0.22 - pulse * 1.22}
        />
      )}
      <circle
        cx={x}
        cy={top ? y : end}
        r={6}
        fill={progress > 0.95 ? honey : "none"}
      />
    </g>
  );
}

function MapScene({ t, copy }) {
  const step = copy.steps.findLastIndex(([at]) => t >= at);
  const [at, , , active] = copy.steps[step] ?? [0, "", "", -9];
  const dt = t - at;
  const exit = ramp(t, 16.53, 0.52);
  return (
    <AbsoluteFill
      style={{
        opacity: ramp(t, 3, 0.25) * (1 - exit),
        transform: "scale(" + (1 - 0.08 * exit) + ")",
      }}
    >
      <div
        style={{
          ...pos(0, 64, 1080),
          ...mono,
          color: honey,
          fontSize: 29,
          textAlign: "center",
          letterSpacing: 4,
        }}
      >
        {copy.chapters[1].toUpperCase()}
      </div>
      <svg width={1080} height={940} style={pos(0, 0)}>
        {copy.clients.map((_, i) => (
          <Wire
            key={i}
            x={220 + i * 320}
            top
            progress={ramp(t, 3.7 + i * 0.07, 0.62)}
            pulse={
              active === -1 && i === 1 ? dt / 0.75 : (t - 3.88 - i * 0.1) / 0.75
            }
          />
        ))}
        {copy.modules.map((_, i) => (
          <Wire
            key={i}
            x={136 + i * 202}
            progress={ramp(t, 4.66 + i * 0.08, 0.56)}
            pulse={active === i ? dt / 0.72 : (t - 4.75 - i * 0.12) / 0.72}
          />
        ))}
      </svg>
      {copy.clients.map((label, i) => (
        <div
          key={label}
          style={{
            ...pos(72 + i * 320, 156, 296, 134),
            ...panel,
            ...center,
            ...appear((t - 3.02 - 0.14 * i) / 0.48),
            borderColor: active === -1 && i === 1 ? honey : "#464649",
            gap: 15,
            fontSize: 36,
            fontWeight: 540,
            letterSpacing: -1.2,
          }}
        >
          <Img
            src={staticFile(logos[i] + ".svg")}
            style={{
              width: 52,
              height: 52,
              filter: "brightness(0) invert(96%)",
            }}
          />
          {label}
        </div>
      ))}
      <div style={{ ...pos(0, 0, 1080, 640), ...appear((t - 4) / 0.55, 0) }}>
        <Brand w={535} y={494} />
      </div>
      {copy.modules.map((label, i) => {
        const Icon = icons[i],
          on = active === i,
          accent = step >= copy.successAt && on ? green : honey;
        return (
          <div
            key={label}
            style={{
              ...pos(42 + i * 202, 704, 188, 182),
              ...panel,
              ...center,
              ...appear((t - 5 - i * 0.08) / 0.4, 22),
              flexDirection: "column",
              gap: 19,
              borderColor: on ? accent : "#414244",
              background: on ? "#27231e" : "#191a1e",
              fontSize: 33,
              letterSpacing: -1.25,
              fontWeight: 575,
            }}
          >
            <Icon strokeWidth={1.6} size={60} color={on ? accent : paper} />
            {label}
          </div>
        );
      })}
      <div style={{ ...pos(60, 966, 960, 325), ...appear((t - 5.6) / 0.45) }}>
        <div
          style={{
            ...mono,
            color: muted,
            fontSize: 30,
            letterSpacing: 2,
            display: "flex",
            alignItems: "center",
            gap: 24,
          }}
        >
          {copy.chapters[2].toUpperCase()}
          <span style={{ height: 2, background: "#424345", flex: 1 }} />
          {String(step + 1).padStart(2, "0")} /{" "}
          {String(copy.steps.length).padStart(2, "0")}
        </div>
        {step < 0 ? (
          <div style={{ ...text, fontSize: 65, marginTop: 40 }}>
            One request.
            <br />
            <span style={{ color: honey }}>Five connected tools.</span>
          </div>
        ) : (
          copy.steps.slice(0, step + 1).map(([time, source, label], i) => {
            const age = step - i + (step ? ease(dt / 0.28) - 1 : 0),
              current = step === i,
              accent = i >= copy.successAt ? green : honey;
            return (
              <div
                key={time}
                style={{
                  ...pos(0, 222 - age * 80, 960, 74),
                  display: "flex",
                  alignItems: "center",
                  gap: 22,
                  fontSize: 45,
                  letterSpacing: -1.5,
                  color: current ? paper : "#b6b6b6",
                  opacity: (1 - clamp(age - 2)) * ramp(t, time, 0.2),
                }}
              >
                {source === "You" ? (
                  <UserRoundCheck size={40} color={honey} />
                ) : current && i < copy.successAt ? (
                  <div style={{ ...center, width: 40 }}>
                    <span
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 20,
                        background: accent,
                      }}
                    />
                  </div>
                ) : (
                  <Check
                    size={40}
                    color={i >= copy.successAt ? green : muted}
                  />
                )}
                <span
                  style={{
                    width: 240,
                    color: current ? accent : muted,
                    fontWeight: 550,
                  }}
                >
                  {source}
                </span>
                {label}
                {source === "Snooze" && current
                  ? ".".repeat(1 + (Math.floor(dt * 4) % 3))
                  : ""}
              </div>
            );
          })
        )}
      </div>
    </AbsoluteFill>
  );
}

function Outro({ t, copy }) {
  return (
    <AbsoluteFill style={{ opacity: ramp(t, 16.65, 0.5) }}>
      <Brand w={803} y={346} />
      <div
        style={{
          ...pos(0, 584, 1080),
          ...text,
          fontSize: 86,
          lineHeight: 1.15,
          textAlign: "center",
        }}
      >
        {copy.close.map((line, i) => (
          <div
            key={line}
            style={{
              ...appear((t - 16.9 - i * 0.14) / 0.4),
              color: i === 2 ? honey : paper,
            }}
          >
            {line}
          </div>
        ))}
      </div>
      <div
        style={{
          ...pos(0, 1055, 1080),
          ...mono,
          ...center,
          ...appear((t - 17.32) / 0.4),
          fontSize: 39,
          gap: 16,
        }}
      >
        {copy.url}
        <ArrowUpRight color={honey} size={46} />
      </div>
    </AbsoluteFill>
  );
}

function Film({ copy }) {
  const frame = useCurrentFrame(),
    { fps } = useVideoConfig(),
    t = frame / fps;
  return (
    <AbsoluteFill
      style={{
        background:
          "radial-gradient(ellipse at -10% 25%,#342818 0%, transparent 52%),linear-gradient(125deg,#101012,#141519)",
        color: paper,
        fontFamily: "Geist",
      }}
    >
      <style>
        {["Geist", "GeistMono"]
          .map(
            (name) =>
              "@font-face{font-family:" +
              name +
              ';src:url("' +
              staticFile(name + ".woff2") +
              '");font-weight:100 900}',
          )
          .join("")}
      </style>
      {t < 3.25 && <Intro t={t} copy={copy} />}
      {t >= 3 && t < 17.1 && <MapScene t={t} copy={copy} />}
      {t > 16.6 && (
        <div
          style={{
            ...pos(0, 0, 1080, 1350),
            opacity: 1 - ramp(t, 19.57, 0.39),
          }}
        >
          <Outro t={t} copy={copy} />
        </div>
      )}
      {t > 19.56 && (
        <div
          style={{ ...pos(0, 0, 1080, 1350), opacity: ramp(t, 19.57, 0.39) }}
        >
          <Intro t={0} copy={copy} />
        </div>
      )}
    </AbsoluteFill>
  );
}
registerRoot(() => (
  <Composition
    id="HiveMind"
    component={Film}
    width={1080}
    height={1350}
    fps={30}
    durationInFrames={600}
    defaultProps={{ copy: story }}
  />
));
