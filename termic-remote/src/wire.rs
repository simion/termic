//! The stream's messages. JSON objects tagged by `t`, sealed one per frame.
//!
//! **Additive contract** (docs/remote.md, "Versions"): a side ignores a
//! message type it does not know (`Unknown`) and fields it does not know
//! (serde's default), every field added after v1 is optional, and the
//! hello and welcome carry a version and a capability list. A newer phone
//! talking to an older desktop turns off what the desktop lacks instead of
//! failing. Shapes are pinned by the tests at the bottom; changing one is a
//! protocol change and must bump `VERSION`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The stream protocol. Bumped only for an incompatible change, which the
/// additive contract exists to avoid.
pub const VERSION: u32 = 1;

/// A `pty_exit` reason: the host restarted onto a new build and ended this
/// PTY. A client that started it starts it again (an agent resumes its
/// session) rather than showing it exited.
pub const PTY_RESTARTED: &str = "restarted";

/// What a host can do, named in `welcome.caps`. A client only uses what is
/// listed.
pub mod caps {
    /// The host accepts the Noise handshake (noise.rs). A client that sees it
    /// uses Noise with that host from then on and never goes back.
    pub const NOISE: &str = "noise1";
    /// In a hello: this client shows `notice` messages.
    pub const NOTICE: &str = "notice";
    /// `tasks` snapshots.
    pub const TASKS: &str = "tasks";
    /// `call`: any CLI verb (termic-proto Request/Reply).
    pub const CALL: &str = "call";
    /// `term_open` / `term_input`: a live terminal.
    pub const TERMINAL: &str = "terminal";
    /// `keys`: keystrokes into an agent without opening its terminal.
    pub const KEYS: &str = "keys";
    /// `transcript`: the agent's turns.
    pub const TRANSCRIPT: &str = "transcript";
    /// `chat_open`: the host pushes a task's turns as they change (`chat`),
    /// so a client asks no `transcript` while one is open.
    pub const CHAT: &str = "chat";
    /// `transcript` and `chat_open` take a `tab`: that agent tab's chat,
    /// not the task's main one.
    pub const CHAT_TAB: &str = "chat_tab";
    /// `away` / `back`: a phone keeps its connection while the app is in the
    /// background, and is reached by push meanwhile, not by `notice`.
    pub const AWAY: &str = "away";
    /// Task rows carry the agent's plan, kept with `termic plan`. The wire
    /// keeps the name it shipped with ("todo"), which phones look for.
    pub const PLAN: &str = "todo";
    /// The `account` call (CLI protocol v34): a task's agent accounts, move
    /// the task to another, and the automatic switch.
    pub const ACCOUNTS: &str = "accounts";
    /// The `credentials` call, on a termic-server: the logins kept there, and
    /// signing in to one from afar.
    pub const CREDENTIALS: &str = "credentials";
    /// Task rows carry their agent's plan usage (`usage`).
    pub const USAGE: &str = "usage";
    /// `voice_start`: talk to a task's Claude through Claude Code's own
    /// voice (dictation and `/voice call`), the phone's microphone routed
    /// into this computer's Termic Audio device. A Mac only.
    pub const VOICE: &str = "voice";
    /// With `voice`: dictation only, no `/voice call` (a Mac before 14.2,
    /// which cannot take Claude's voice from its process). A phone hides
    /// its call button.
    pub const VOICE_NO_CALL: &str = "voice_no_call";
    /// With `voice`: Antigravity's tasks talk too (its `/voice dictate` and
    /// `/voice live`). Without it a phone offers voice on Claude's only.
    pub const VOICE_AGY: &str = "voice_agy";
    /// With `voice`: Codex's tasks take calls (its `/voice` conversation,
    /// F8). Codex has no dictation, so a phone shows the call button only.
    pub const VOICE_CODEX: &str = "voice_codex";
    /// `term_size`: the client sizes the open terminal's PTY. Only a host
    /// whose PTYs have no screen of their own offers it (termic-server); a
    /// desktop's PTY is sized by its own window, so a client follows that
    /// size instead. Its presence is how a client tells the two apart.
    pub const RESIZE: &str = "resize";
    /// `p2p_offer`: over a relayed connection, the phone may open a direct
    /// path (WebRTC, docs/remote.md "Direct path") and move to it. Only on a
    /// connection that came through the relay, so only for Pro phones.
    pub const P2P: &str = "p2p";
    /// On a termic-server, to a phone: tasks can be started (`new`, `agents`,
    /// `prompts`) and grouped (`group`). A desktop always could, and says
    /// nothing.
    pub const NEW_TASK: &str = "new_task";
    /// The phone may report its measured round trip (`ClientMsg::Rtt`);
    /// an older host would drop the connection on it.
    pub const RTT: &str = "rtt";
    /// `pty_open` and friends: extra terminals (a shell, a script) in a
    /// project's folder, several at once, apart from the agent's.
    pub const PTY: &str = "pty";
    /// `pty_open` PTYs belong to the host and outlive a connection; open
    /// one again by its `pid` to attach (with `seen` to skip what you have).
    pub const PTY_KEEP: &str = "pty_keep";
    /// termic-server to a desktop: `voice_start` with a `pty_open` pid as
    /// its `task` gives that Claude Code the phone's microphone, and on a
    /// call sends its voice back (termic-server voice.rs). Linux only.
    pub const PTY_VOICE: &str = "pty_voice";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientKind {
    /// A phone: a remote control of the host.
    Phone,
    /// Another Termic.
    Computer,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostKind {
    /// The Termic desktop app.
    Desktop,
    /// A headless `termic-server`.
    Server,
    #[serde(other)]
    Other,
}

/// Client to host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    /// The first sealed frame. Proves the key; says who is connecting.
    Hello {
        v: u32,
        /// What the client calls itself ("Alice's iPhone").
        name: String,
        kind: ClientKind,
        #[serde(default)]
        caps: Vec<String>,
        /// A computer's own app version, for the pair's "version" column.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app_version: Option<String>,
        /// A computer: what it lets the host do on IT (keeps "Lets this
        /// computer" current, as calls did before the stream).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        grant: Option<String>,
        /// A computer: its own listener port, so an address change is
        /// learned in-band.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
        /// A phone: "ios" or "android", for its row in Settings > Mobile.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        os: Option<String>,
    },
    /// Run one CLI verb. `req` is a termic-proto `Request`, unchanged.
    Call {
        id: String,
        req: Value,
        /// A computer's CLI protocol (termic-proto `PROTOCOL_VERSION`).
        /// Verbs grow fields between versions and a field the other side
        /// does not know is dropped silently, so a mismatch is refused
        /// with both versions named. A phone sends none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proto: Option<u32>,
    },
    /// Watch a task's terminal: the agent tab by default, or `tab`. One
    /// terminal per connection; opening another closes the first.
    TermOpen {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
    },
    TermClose {},
    /// Keystrokes into the open terminal, base64.
    TermInput { data: String },
    /// Size the open terminal's PTY (only to a host offering `resize`).
    /// Every client watching it gets `term_resize`.
    TermSize { cols: u16, rows: u16 },
    /// Start a program on a fresh PTY in `cwd` (a project's folder or one
    /// of its worktrees), `argv` empty for the login shell. `pid` is the
    /// client's name for it; output comes back as `pty_data` with it.
    /// On a host offering `pty_keep`, the PTY belongs to the host and
    /// outlives the connection: `pty_open` with the `pid` of one still
    /// running attaches to it instead (`argv` and `cwd` then ignored), and
    /// `seen` (bytes of its output already received) skips what the client
    /// has. `seen` also means attach only: with nothing running under the
    /// `pid` the host answers `pty_exit` rather than starting it again.
    /// Elsewhere it ends with the connection.
    PtyOpen {
        pid: String,
        cwd: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        argv: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env: Vec<(String, String)>,
        cols: u16,
        rows: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seen: Option<u64>,
    },
    /// Keystrokes into a `pty_open` PTY, base64.
    PtyInput { pid: String, data: String },
    PtyResize { pid: String, cols: u16, rows: u16 },
    /// End it (SIGHUP, then kill).
    PtyKill { pid: String },
    /// Keystrokes into a task's agent without watching it (an answer
    /// from a list or the chat), base64.
    Keys {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
        data: String,
        /// When set, the host answers with an `ack` carrying it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// The `question.id` these keys answer. The host refuses them
        /// (`ack` with ok false, message "stale") if the agent's screen no
        /// longer shows that question: an answer to a question that moved
        /// on is a guess typed into whatever came next.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        question: Option<String>,
    },
    /// Stop the agent's current turn. The host knows which key does that
    /// for which agent (Esc for claude, Ctrl-C for others).
    Interrupt {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    /// Send the open terminal's backlog again (the client knows it missed
    /// something, e.g. it was backgrounded).
    Resync {},
    /// The agent's turns, once. The client asks again when the task's
    /// state changes; nothing is polled on the host.
    Transcript {
        id: String,
        task: String,
        /// An agent tab of the task (`cap::CHAT_TAB`); None is its main agent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
    },
    /// Push `task`'s turns while it is open (`ServerMsg::Chat`): all of them
    /// at once, then only what changed. Replaces an open one.
    ChatOpen {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
    },
    /// Stop pushing turns.
    ChatClose {},
    /// The next piece of a file an agent showed (`Turn.files`), from byte
    /// `at`. By the id the turn carried: a client never names a path.
    FileGet { id: String, task: String, file: String, at: u64 },
    /// Superseded by `push_reg`: a raw device token is useless without the
    /// push service's keys. Still parsed (older phones send it), never used.
    PushToken { platform: String, token: String },
    /// Where to push to this phone while it is away (docs/remote.md, Push):
    /// the opaque `handle` termic.dev issued for its device token, the
    /// 32-byte key (base64url) a push to it is sealed with, and its
    /// entitlement token (empty without one). Sent on every connect after
    /// the welcome, and again when the token is refreshed; an empty handle
    /// unregisters.
    PushReg {
        handle: String,
        key: String,
        #[serde(default)]
        ent: String,
        /// Whether this phone can be notified, in its own words: `on`, `off`
        /// (the switch in the app), `denied` (the phone's settings), `no_pro`
        /// or `unavailable`. Empty from an older app.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        state: String,
    },
    /// Set this computer's phone-notification delays (the same two settings
    /// as its Settings > Notifications): seconds without input before paired
    /// phones are told an agent needs them, and that one finished. 0 always,
    /// -1 never. Answered with `ServerMsg::NotifyPrefs`.
    NotifyPrefs { attention_s: i32, done_s: i32 },
    Ping {},
    /// The app went to the background with this connection kept: treat the
    /// phone as away (push, no notices) until `back`.
    Away {},
    /// The app is in front again.
    Back {},
    /// A WebRTC offer (SDP, gathering complete) for a direct path to this
    /// host. Answered with `ServerMsg::P2pAnswer` carrying the same `id`.
    /// Only where the welcome offered `caps::P2P`.
    P2pOffer { id: String, sdp: String },
    /// The phone's last measured round trip to this host (its `ping` to the
    /// `pong`), in ms, for Settings > Mobile. Sent after each pong.
    Rtt { ms: u32 },
    /// Talk to a task's Claude through Claude Code's own voice
    /// (docs/remote.md, Voice). `mode` "dictate" holds its push-to-talk
    /// key while the phone records; "call" starts `/voice call`. The
    /// phone's microphone follows as `voice_audio`. One at a time on a
    /// computer; answered with `voice_state`.
    VoiceStart {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
        mode: String,
    },
    /// The phone's microphone: 16 kHz mono signed 16-bit little-endian
    /// PCM, base64.
    VoiceAudio { data: String },
    /// End it. Dictation: "keep" hands the words to the phone (a last
    /// `voice_text` with `done`) and empties the agent's input box;
    /// "cancel" drops them. A call hangs up on either.
    VoiceStop { action: String },
    #[serde(other)]
    Unknown,
}

/// Host to client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Welcome {
        v: u32,
        id: String,
        name: String,
        version: String,
        kind: HostKind,
        caps: Vec<String>,
        /// What the host lets this client do: "drive" or "reply".
        #[serde(default, skip_serializing_if = "Option::is_none")]
        grant: Option<String>,
        /// The oldest Termic desktop this host works with (compat.rs). A
        /// client older than this says so and updates itself; a host from
        /// before minimums sends none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        needs: Option<String>,
        /// Where a phone can reach this host now (host:port, the pairing
        /// link's `h` list, its .local name included). A phone saves it, so
        /// a computer the router moved to another address is still found.
        /// Empty from a host that does not say.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        hosts: Vec<String>,
    },
    /// Every task and its state. A full snapshot on connect and on every
    /// change, never a delta: a client that misses one gets the next.
    Tasks { tasks: Vec<TaskRow> },
    /// The machines this computer drives (termic-proto `MachineInfo`, as
    /// `peer_connect` answers), sent to phones when the list or a state
    /// changes. An older phone ignores the type.
    Machines { machines: Vec<Value> },
    Reply { id: String, reply: Value },
    /// Output while call `id` runs: today the creation log and setup
    /// script of a `new`, the lines the desktop shows while it creates.
    /// Sent to phones only; an older phone ignores the type.
    CallProgress { id: String, data: String },
    /// The terminal from scratch: its size and the retained output to
    /// replay. Sent on open, after `resync`, and when the client fell behind.
    TermReset {
        task: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab: Option<String>,
        cols: u16,
        rows: u16,
        data: String,
    },
    /// Live output, base64.
    TermData { data: String },
    /// The desktop resized the terminal (the host owns the size).
    TermResize { cols: u16, rows: u16 },
    /// The terminal ended: "exited", "archived", "closed".
    TermClosed { reason: String },
    /// Output of a `pty_open` PTY, base64. `at`: the offset of its first
    /// byte in the PTY's whole output, on the backlog an open or attach
    /// sends first (so a client after a gap knows where it is).
    PtyData {
        pid: String,
        data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<u64>,
    },
    /// A `pty_open` PTY ended, or never started (`reason` says why).
    PtyExit { pid: String, reason: String },
    /// The process a `pty_kill` ended is gone: the same `pid` can be opened
    /// again without two of them running. Not a `pty_exit`, which would end a
    /// PTY already opened anew under that `pid`.
    PtyKilled { pid: String },
    Transcript {
        id: String,
        task: String,
        turns: Vec<Turn>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// The open chat's turns: the client's previous list (empty at first)
    /// becomes `prev[drop..drop + keep]` followed by `turns`. `error`: why
    /// there are none now (the list is then unchanged).
    Chat {
        task: String,
        #[serde(default)]
        drop: usize,
        #[serde(default)]
        keep: usize,
        #[serde(default)]
        turns: Vec<Turn>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// A piece of a file (base64), and the whole file's size. `error`: gone.
    FileData {
        id: String,
        #[serde(default)]
        data: String,
        #[serde(default)]
        size: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Pong {},
    /// The answer to a `keys` or `interrupt` that carried an id.
    Ack {
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// Something the client asked for failed outside any `call`.
    Error { message: String },
    /// This host is reachable through the relay too (docs/remote.md,
    /// Relay): its random relay address and the relay servers to dial with
    /// it when the direct addresses fail. Sent to a phone after the welcome
    /// while the relay is on.
    Relay {
        addr: String,
        servers: Vec<String>,
        /// STUN servers (`stun:host:port`) for a direct path (`caps::P2P`).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        stun: Vec<String>,
    },
    /// The answer to `ClientMsg::P2pOffer`: the host's SDP, or why not.
    P2pAnswer {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// An agent's message to the user (`termic notify`), for a phone that has
    /// the app open and said it shows these (`caps::NOTICE` in its hello).
    Notice {
        title: String,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<String>,
    },
    /// This computer's phone-notification delays, after the welcome and in
    /// answer to `ClientMsg::NotifyPrefs`.
    NotifyPrefs { attention_s: i32, done_s: i32 },
    /// The voice session: "live" (listening, or the call is up), "ended",
    /// or "error" with `message`.
    VoiceState {
        state: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// What Claude Code has heard so far, as its input box shows it.
    /// `done` on the last one, after a `voice_stop` "keep": the words are
    /// the phone's now (the box was emptied).
    VoiceText {
        text: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        done: bool,
    },
    /// A call's other side, Claude's voice, as the phone's `voice_audio`.
    VoiceAudio { data: String },
    #[serde(other)]
    Unknown,
}

/// One step of a task's plan (`termic plan`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct PlanRow {
    pub text: String,
    /// "pending", "in_progress" or "completed".
    pub status: String,
}

/// One plan limit: how much is used and when it starts again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct UsageWindow {
    /// 0 to 100.
    pub used: f64,
    /// Epoch seconds, when the host knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

/// A task's agent plan usage, as the desktop's footer shows it. A window the
/// agent does not report is absent (Claude's plans with no session limit).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct UsageRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<UsageWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weekly: Option<UsageWindow>,
    /// The account it is for, as shown (its label), when it has a name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// When it was read, epoch ms: Claude reports only while it works.
    pub updated_ms: i64,
    /// How full the task's main conversation is, when its agent reports it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<UsageContext>,
}

/// A conversation's context window: `used` is 0 to 100, the agent's own
/// figure; `tokens` of `window` are the counts behind it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct UsageContext {
    pub used: f64,
    pub tokens: i64,
    pub window: i64,
}

/// One task as a client lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TaskRow {
    pub id: String,
    pub name: String,
    pub project: String,
    /// The default agent id ("claude").
    pub agent: String,
    /// Whether the host can show this task's conversation (`transcript`).
    /// False: a client opens its terminal instead, which every agent has.
    /// Absent from older hosts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// "working" | "waiting" | "done" | "idle" | "inactive" | "unknown".
    pub state: String,
    pub tabs: Vec<TabRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<Diff>,
    /// Creation time, RFC 3339.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    /// Shares the project's own checkout rather than a worktree.
    pub is_main_checkout: bool,
    /// When `state` last changed, epoch ms (the "2m" in a list).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<i64>,
    /// While working: what the agent says it is doing, one line.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    /// While waiting: the question on the agent's screen, if it could be
    /// read. Absent means "look at the terminal".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<Question>,
    // How the host's own sidebar files and marks the task, so a client
    // draws it the same way. All optional: a host that has none of these
    // (termic-server) sends none, and a client that does not know them
    // ignores them.
    /// The task group it is in (a colour rail and a header on the host).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<RowGroup>,
    /// The folder its project sits in (projects sharing a name).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_group: Option<RowGroup>,
    /// Pinned on the host: it stays listed whatever the filters say.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    /// The host's display order: its project's position, then the task's
    /// within the project. A client keeps them rather than re-sorting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_order: Option<u32>,
    /// The agent's plan (`termic plan`); empty when it keeps none. On the
    /// wire as `todos`, the name phones already read.
    #[serde(rename = "todos", skip_serializing_if = "Vec::is_empty")]
    pub plan: Vec<PlanRow>,
    /// The agent's plan usage, when it reports any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
    /// The task's pull or merge request, as the host last read it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<RowPr>,
    /// Its project's id: two projects can share a name (one here, one on a
    /// server), so a client groups by this when it is present.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub project_id: String,
    /// The server its project lives on, by name (a server project).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// Its project is folded shut in the host's sidebar.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub project_collapsed: bool,
    /// The host's sidebar marks where it runs (main checkout or worktree),
    /// as its taskLocationIcon setting says. Absent from older hosts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location_icon: Option<bool>,
    /// The host profile its project belongs to. Absent on a host with no
    /// profiles (and on termic-server): one unnamed profile, nothing to pick.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<RowProfile>,
}

/// A host profile (docs/profiles.md): `id` is its slug, `accent` its
/// `#rrggbb` colour, as the host's own profile strip draws it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RowProfile {
    pub id: String,
    pub name: String,
    pub accent: String,
}

/// A task group or a project folder. `color` is an accent KEY ("teal"),
/// never a literal colour: each client maps it to its own palette.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RowGroup {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Folded shut in the host's sidebar, so a client can open in the same
    /// shape.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub collapsed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RowPr {
    pub number: u64,
    /// "open" | "draft" | "merged" | "closed", when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// "github" | "gitlab" | "azure": PR or MR in the label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

/// A property an agent put on a tab (`termic prop`, e.g. ticket=ABC-1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RowProp {
    pub key: String,
    pub value: String,
}

/// A question an agent is asking, read off its screen.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Question {
    /// Stable while the same question is on screen; changes when it does.
    /// `keys.question` carries it back.
    pub id: String,
    /// "command" | "edit" | "fetch" | "menu".
    pub kind: String,
    /// "Do you want to proceed?"
    pub title: String,
    /// What it is about: the command, the file, the URL. Shown in full.
    pub body: String,
    /// The agent's own options, in order, verbatim.
    pub options: Vec<QuestionOption>,
    /// Claude's AskUserQuestion with several questions or a multi-select
    /// one: every question still to answer, read from its transcript, so a
    /// phone answers them all and submits once. Absent: answer `options`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quiz: Option<Quiz>,
}

/// The questions of an AskUserQuestion from the one on screen onward. The
/// client types its answers itself (see the phone's quizKeys): `cursor` is
/// the highlighted row of the first item, and each later item starts on
/// its first row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Quiz {
    pub cursor: usize,
    pub items: Vec<QuizItem>,
    /// How its answers are typed. Empty: Claude's (Enter picks, a typed
    /// answer goes on the row after the options, a Submit step ends it).
    /// "codex": Enter answers and moves on (the last submits all), a typed
    /// answer is a note on "None of the above" (Tab), no Submit step.
    /// "agy": Enter answers and moves on (the last submits all), a typed
    /// answer is Enter on "Write-in..." then the text, no Submit step.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub flow: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct QuizItem {
    pub header: String,
    pub question: String,
    /// Several answers (Enter toggles a row, Tab moves on) or one (Enter
    /// picks it and moves on).
    pub multi: bool,
    pub options: Vec<QuizChoice>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct QuizChoice {
    pub label: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Ticked on screen already (multi-select, the first item only).
    pub checked: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct QuestionOption {
    pub label: String,
    /// What to type to choose it (base64), computed from the screen: the
    /// arrow keys from the highlighted option to this one, then Enter.
    pub keys: String,
    /// The option the agent has highlighted now (Enter picks it).
    pub selected: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TabRow {
    pub id: String,
    pub title: String,
    pub agent: String,
    pub state: String,
    pub is_default: bool,
    /// "agent" | "shell" | "terminal" (a custom terminal) | "run" (the run
    /// script's tab). Absent from an older host, which sent agent tabs only.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    /// A PTY is running in it, so `term_open` with this tab can attach.
    /// Absent from an older host: treat as openable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
    /// `Some(false)`: this host cannot stream the tab to another machine (a
    /// plain shell or a custom terminal keeps no retained output and is not
    /// addressable). Absent: viewable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewable: Option<bool>,
    /// What the tab's agent labelled it with, in the order first set.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub props: Vec<RowProp>,
    /// Work the agent handed off and is waiting on (the desktop's
    /// `DelegatedWork`: label, count, partial), so a client draws the
    /// waiting ring, not a spinner, while its subagents run. Absent: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegated: Option<serde_json::Value>,
    /// The built-in agent a custom one is a copy of ("claude" for a Claude
    /// clone), when it differs from `agent`: a client that treats an agent
    /// specially (the phone's wheel pacing) knows the copy. Absent: `agent`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_agent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Diff {
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
}

/// One entry of an agent's transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Turn {
    /// "user" | "assistant" | "tool".
    pub role: String,
    pub text: String,
    /// For a tool call: the tool's name ("Bash", "Edit").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    /// For a tool call: what it did in full, bounded (transcript.rs): an
    /// edit's diff (`-`/`+` lines) or what the call returned. Absent from
    /// an older host, and for a call with nothing to show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// For a tool call: no result yet, so it is still running (a client
    /// draws "Running"). Absent from an older host, and once it returns.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    /// What the agent showed the user here, fetched with `file_get`. An older
    /// client draws the turn's text, the caption.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<TurnFile>,
}

/// A file an agent showed the user.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TurnFile {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    /// Where the host found it. Never sent.
    #[serde(skip)]
    pub src: String,
}

/// What turns `prev` into `next` as a `ServerMsg::Chat` does: `(drop, keep,
/// the turns after them)`. The window slides (oldest turns fall off the
/// front) and the newest turn grows, so the old list's tail is usually the
/// new one's head.
pub fn chat_delta(prev: &[Turn], next: &[Turn]) -> (usize, usize, Vec<Turn>) {
    let drop = next.first().and_then(|f| prev.iter().position(|p| p == f)).unwrap_or(prev.len());
    let keep = prev[drop..].iter().zip(next).take_while(|(a, b)| a == b).count();
    (drop, keep, next[keep..].to_vec())
}

impl ClientMsg {
    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
    /// None only for bytes that are not JSON at all; an unknown `t` is
    /// `Unknown`, which the host ignores.
    pub fn parse(b: &[u8]) -> Option<ClientMsg> {
        serde_json::from_slice(b).ok()
    }
}

impl ServerMsg {
    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
    pub fn parse(b: &[u8]) -> Option<ServerMsg> {
        serde_json::from_slice(b).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The frozen shapes. Clients (the phone app among them) mirror exactly
    /// these; changing one breaks every phone in the field.
    #[test]
    fn client_shapes_are_frozen() {
        let cases: Vec<(ClientMsg, Value)> = vec![
            (
                ClientMsg::Hello { v: 1, name: "Phone".into(), kind: ClientKind::Phone, caps: vec![], app_version: None, grant: None, port: None, os: None },
                json!({"t":"hello","v":1,"name":"Phone","kind":"phone","caps":[]}),
            ),
            (ClientMsg::Call { id: "1".into(), req: json!({"cmd":"list"}), proto: None }, json!({"t":"call","id":"1","req":{"cmd":"list"}})),
            (ClientMsg::TermOpen { task: "x".into(), tab: None }, json!({"t":"term_open","task":"x"})),
            (ClientMsg::PtyOpen { pid: "p1".into(), cwd: "/r".into(), argv: vec![], env: vec![], cols: 80, rows: 24, seen: None }, json!({"t":"pty_open","pid":"p1","cwd":"/r","cols":80,"rows":24})),
            (ClientMsg::PtyKill { pid: "p1".into() }, json!({"t":"pty_kill","pid":"p1"})),
            (ClientMsg::TermClose {}, json!({"t":"term_close"})),
            (ClientMsg::TermInput { data: "DQ==".into() }, json!({"t":"term_input","data":"DQ=="})),
            (ClientMsg::TermSize { cols: 132, rows: 43 }, json!({"t":"term_size","cols":132,"rows":43})),
            (ClientMsg::Keys { task: "x".into(), tab: None, data: "Gw==".into(), id: None, question: None }, json!({"t":"keys","task":"x","data":"Gw=="})),
            (
                ClientMsg::Keys { task: "x".into(), tab: None, data: "DQ==".into(), id: Some("k1".into()), question: Some("q9".into()) },
                json!({"t":"keys","task":"x","data":"DQ==","id":"k1","question":"q9"}),
            ),
            (ClientMsg::Interrupt { task: "x".into(), tab: None, id: Some("i1".into()) }, json!({"t":"interrupt","task":"x","id":"i1"})),
            (ClientMsg::Resync {}, json!({"t":"resync"})),
            (ClientMsg::Transcript { id: "2".into(), task: "x".into(), tab: None }, json!({"t":"transcript","id":"2","task":"x"})),
            (ClientMsg::Transcript { id: "2".into(), task: "x".into(), tab: Some("t2".into()) }, json!({"t":"transcript","id":"2","task":"x","tab":"t2"})),
            (ClientMsg::ChatOpen { task: "x".into(), tab: Some("t2".into()) }, json!({"t":"chat_open","task":"x","tab":"t2"})),
            (ClientMsg::VoiceStart { task: "x".into(), tab: None, mode: "dictate".into() }, json!({"t":"voice_start","task":"x","mode":"dictate"})),
            (ClientMsg::VoiceAudio { data: "AAA=".into() }, json!({"t":"voice_audio","data":"AAA="})),
            (ClientMsg::VoiceStop { action: "keep".into() }, json!({"t":"voice_stop","action":"keep"})),
            (ClientMsg::Ping {}, json!({"t":"ping"})),
            (ClientMsg::Rtt { ms: 43 }, json!({"t":"rtt","ms":43})),
            (
                ClientMsg::PushReg { handle: "aGFuZGxl".into(), key: "a2V5".into(), ent: "e.s".into(), state: String::new() },
                json!({"t":"push_reg","handle":"aGFuZGxl","key":"a2V5","ent":"e.s"}),
            ),
            (
                ClientMsg::PushReg { handle: "".into(), key: "".into(), ent: "e.s".into(), state: "off".into() },
                json!({"t":"push_reg","handle":"","key":"","ent":"e.s","state":"off"}),
            ),
            (ClientMsg::NotifyPrefs { attention_s: 30, done_s: -1 }, json!({"t":"notify_prefs","attention_s":30,"done_s":-1})),
        ];
        for (msg, want) in cases {
            assert_eq!(serde_json::to_value(&msg).unwrap(), want);
            assert_eq!(serde_json::from_value::<ClientMsg>(want).unwrap(), msg);
        }
    }

    #[test]
    fn server_shapes_are_frozen() {
        let row = TaskRow { id: "1".into(), name: "fix".into(), project: "api".into(), agent: "claude".into(), state: "working".into(), ..Default::default() };
        let cases: Vec<(ServerMsg, Value)> = vec![
            (
                ServerMsg::Welcome { v: 1, id: "i".into(), name: "Mac".into(), version: "1.18.0".into(), kind: HostKind::Desktop, caps: vec!["tasks".into()], grant: Some("drive".into()), needs: None, hosts: vec![] },
                json!({"t":"welcome","v":1,"id":"i","name":"Mac","version":"1.18.0","kind":"desktop","caps":["tasks"],"grant":"drive"}),
            ),
            // Where a phone reaches it now (its .local name included).
            (
                ServerMsg::Welcome { v: 1, id: "i".into(), name: "Mac".into(), version: "2.3.0".into(), kind: HostKind::Desktop, caps: vec![], grant: None, needs: None, hosts: vec!["192.168.1.7:47321".into(), "termic-0123456789ab.local:47321".into()] },
                json!({"t":"welcome","v":1,"id":"i","name":"Mac","version":"2.3.0","kind":"desktop","caps":[],"hosts":["192.168.1.7:47321","termic-0123456789ab.local:47321"]}),
            ),
            (
                ServerMsg::Tasks { tasks: vec![row] },
                json!({"t":"tasks","tasks":[{"id":"1","name":"fix","project":"api","agent":"claude","state":"working","tabs":[],"is_main_checkout":false}]}),
            ),
            (ServerMsg::TermReset { task: "1".into(), tab: None, cols: 80, rows: 24, data: "".into() }, json!({"t":"term_reset","task":"1","cols":80,"rows":24,"data":""})),
            (ServerMsg::TermData { data: "eA==".into() }, json!({"t":"term_data","data":"eA=="})),
            (ServerMsg::TermResize { cols: 100, rows: 30 }, json!({"t":"term_resize","cols":100,"rows":30})),
            (ServerMsg::TermClosed { reason: "exited".into() }, json!({"t":"term_closed","reason":"exited"})),
            (ServerMsg::Pong {}, json!({"t":"pong"})),
            (ServerMsg::VoiceState { state: "error".into(), message: Some("busy".into()) }, json!({"t":"voice_state","state":"error","message":"busy"})),
            (ServerMsg::VoiceText { text: "hi".into(), done: false }, json!({"t":"voice_text","text":"hi"})),
            (ServerMsg::VoiceText { text: "hi".into(), done: true }, json!({"t":"voice_text","text":"hi","done":true})),
            (ServerMsg::VoiceAudio { data: "AAA=".into() }, json!({"t":"voice_audio","data":"AAA="})),
            (ServerMsg::PtyData { pid: "p1".into(), data: "eA==".into(), at: None }, json!({"t":"pty_data","pid":"p1","data":"eA=="})),
            (ServerMsg::PtyExit { pid: "p1".into(), reason: "exited".into() }, json!({"t":"pty_exit","pid":"p1","reason":"exited"})),
            (ServerMsg::PtyKilled { pid: "p1".into() }, json!({"t":"pty_killed","pid":"p1"})),
            (ServerMsg::Ack { id: "k1".into(), ok: false, message: Some("stale".into()) }, json!({"t":"ack","id":"k1","ok":false,"message":"stale"})),
            (
                ServerMsg::Relay { addr: "AAECAwQFBgcICQoLDA0ODw".into(), servers: vec!["wss://relay-eu-central.termic.dev".into()], stun: vec![] },
                json!({"t":"relay","addr":"AAECAwQFBgcICQoLDA0ODw","servers":["wss://relay-eu-central.termic.dev"]}),
            ),
            (
                ServerMsg::Relay { addr: "A".into(), servers: vec![], stun: vec!["stun:203.0.113.1:3478".into()] },
                json!({"t":"relay","addr":"A","servers":[],"stun":["stun:203.0.113.1:3478"]}),
            ),
            (ServerMsg::P2pAnswer { id: "o1".into(), sdp: Some("v=0".into()), error: None }, json!({"t":"p2p_answer","id":"o1","sdp":"v=0"})),
            (ServerMsg::P2pAnswer { id: "o2".into(), sdp: None, error: Some("no".into()) }, json!({"t":"p2p_answer","id":"o2","error":"no"})),
        ];
        for (msg, want) in cases {
            assert_eq!(serde_json::to_value(&msg).unwrap(), want);
            assert_eq!(serde_json::from_value::<ServerMsg>(want).unwrap(), msg);
        }
    }

    #[test]
    fn unknown_types_and_fields_are_ignored_not_errors() {
        assert_eq!(ClientMsg::parse(br#"{"t":"teleport","to":"mars"}"#), Some(ClientMsg::Unknown));
        assert_eq!(ServerMsg::parse(br#"{"t":"hologram"}"#), Some(ServerMsg::Unknown));
        let m = ClientMsg::parse(br#"{"t":"ping","future_field":1}"#).unwrap();
        assert_eq!(m, ClientMsg::Ping {});
        let row: TaskRow = serde_json::from_value(json!({"id":"1","state":"working","priority":"high"})).unwrap();
        assert_eq!(row.state, "working");
        assert!(ClientMsg::parse(b"not json").is_none());
    }

    /// An older phone's `push_token` still parses (and is ignored by the
    /// host); a `push_reg` without `ent` reads as no entitlement.
    #[test]
    fn push_token_still_parses_and_push_reg_ent_defaults_empty() {
        assert_eq!(
            ClientMsg::parse(br#"{"t":"push_token","platform":"ios","token":"ab"}"#),
            Some(ClientMsg::PushToken { platform: "ios".into(), token: "ab".into() })
        );
        assert_eq!(
            ClientMsg::parse(br#"{"t":"push_reg","handle":"h","key":"k"}"#),
            Some(ClientMsg::PushReg { handle: "h".into(), key: "k".into(), ent: String::new(), state: String::new() })
        );
    }

    #[test]
    fn a_chat_delta_rebuilds_the_new_list() {
        let t = |s: &str| Turn { role: "user".into(), text: s.into(), ..Default::default() };
        let apply = |prev: &[Turn], (d, k, rest): (usize, usize, Vec<Turn>)| [&prev[d..d + k], &rest[..]].concat();
        let cases: [(Vec<Turn>, Vec<Turn>); 5] = [
            (vec![], vec![t("a"), t("b")]),
            (vec![t("a"), t("b")], vec![t("a"), t("b"), t("c")]),
            (vec![t("a"), t("b")], vec![t("a"), t("B")]),
            (vec![t("a"), t("b"), t("c")], vec![t("b"), t("c"), t("d")]),
            (vec![t("a")], vec![t("x")]),
        ];
        for (prev, next) in cases {
            let d = chat_delta(&prev, &next);
            assert_eq!(apply(&prev, d.clone()), next);
            if next.starts_with(&prev) {
                assert_eq!(d.2.len(), next.len() - prev.len(), "only the new turns are sent");
            }
        }
    }

    #[test]
    fn a_hello_from_a_newer_client_still_parses() {
        let m = ClientMsg::parse(br#"{"t":"hello","v":7,"name":"P","kind":"watch","caps":["x"],"push_token":"abc"}"#).unwrap();
        match m {
            ClientMsg::Hello { v, kind, .. } => {
                assert_eq!(v, 7);
                assert_eq!(kind, ClientKind::Other);
            }
            _ => panic!("not a hello"),
        }
    }

    /// The sidebar fields: present when set, absent when not, and an old
    /// row (none of them) still reads.
    #[test]
    fn a_row_carries_its_group_folder_pin_order_pr_and_props() {
        let row = TaskRow {
            id: "1".into(),
            name: "fix".into(),
            project: "api".into(),
            agent: "claude".into(),
            state: "idle".into(),
            tabs: vec![TabRow { id: "t".into(), title: "claude".into(), agent: "claude".into(), state: "idle".into(), is_default: true, kind: "agent".into(), live: Some(true), viewable: None, props: vec![RowProp { key: "ticket".into(), value: "ABC-1".into() }], delegated: None, base_agent: None }],
            group: Some(RowGroup { id: "g".into(), name: "Auth".into(), color: Some("teal".into()), ..Default::default() }),
            project_group: Some(RowGroup { id: "Backend".into(), name: "Backend".into(), color: None, ..Default::default() }),
            pinned: true,
            project_order: Some(2),
            order: Some(0),
            pr: Some(RowPr { number: 42, state: Some("open".into()), title: Some("Fix login".into()), url: Some("https://github.com/acme/api/pull/42".into()), provider: Some("github".into()) }),
            ..Default::default()
        };
        let want = json!({
            "id":"1","name":"fix","project":"api","agent":"claude","state":"idle","is_main_checkout":false,
            "tabs":[{"id":"t","title":"claude","agent":"claude","state":"idle","is_default":true,"kind":"agent","live":true,"props":[{"key":"ticket","value":"ABC-1"}]}],
            "group":{"id":"g","name":"Auth","color":"teal"},
            "project_group":{"id":"Backend","name":"Backend"},
            "pinned":true,"project_order":2,"order":0,
            "pr":{"number":42,"state":"open","title":"Fix login","url":"https://github.com/acme/api/pull/42","provider":"github"}
        });
        assert_eq!(serde_json::to_value(&row).unwrap(), want);
        assert_eq!(serde_json::from_value::<TaskRow>(want).unwrap(), row);
        let old: TaskRow = serde_json::from_value(json!({"id":"1","name":"fix","project":"api","agent":"claude","state":"idle","tabs":[{"id":"t","title":"c","agent":"claude","state":"idle","is_default":true}],"is_main_checkout":false})).unwrap();
        assert_eq!((old.group, old.pinned, old.order, old.pr, old.tabs[0].props.len()), (None, false, None, None, 0));
        assert_eq!((old.tabs[0].kind.as_str(), old.tabs[0].live, old.tabs[0].viewable), ("", None, None), "an older host's tab: an agent, openable");
    }
}
