import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useNavigate } from "@tanstack/react-router";
import { ParticipantTile, useDataChannel, useTracks } from "@livekit/components-react";
import { Room, RoomEvent, Track, type RemoteTrack } from "livekit-client";
import { AnimatePresence, motion } from "framer-motion";
import { Swords, X, Gift as GiftIcon, Heart, Crown, Flame, Coins } from "lucide-react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { GiftGlyph } from "@/components/GiftGlyph";
import {
  listLiveRooms,
  listLiveRoomGuests,
  invitePkBattle,
  startDuetBattle,
  respondToPkBattle,
  rematchPkBattle,
  endPkBattle,
  getPkBattle,
  sendTaps,
} from "@/functions/live";
import { getWallet, listGiftCatalog, sendGift } from "@/functions/wallet";
import { translateServerError } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type Role = "host" | "guest" | "viewer";
type Side = "A" | "B";
type PkData = NonNullable<Awaited<ReturnType<typeof getPkBattle>>>;
type UserBrief = { id: string; name: string; handle?: string; avatarUrl: string };

type FloatingHeart = { id: number; x: number; y: number; drift: number; tone: string };
type GiftBanner = {
  id: number;
  name: string;
  avatarUrl: string;
  giftKey: string;
  emoji: string;
  coins: number;
  count: number;
  fromUserId: string;
};

// A gift this big takes the middle of the screen for a moment instead of only a banner.
const BIG_GIFT_COINS = 500;
const HEART_TONES = ["text-brand-coral", "text-brand-gold", "text-brand-teal", "text-white"];

let nextId = 1;

/**
 * Everything battle-related for one live room — TikTok-style: the host's Battle button (fight a
 * guest on your own stage, or link up with another live room), the invite/accept flow, and once
 * a round runs, the split stage with the "who's leading" bar that gifts (their coins) and heart
 * taps (a point each) push, the round clock, top supporters per side, the round result with its
 * MVP, and rematch. Also the parts of a live that work with or without a battle: tap anywhere to
 * send hearts, the gift button, and gifts landing on screen for everyone.
 * Rendered inside <LiveKitRoom> (useDataChannel/useTracks need the room context).
 */
export function PkBattlePanel({
  roomId,
  host,
  role,
  roomType,
}: {
  roomId: string;
  host: UserBrief | null;
  role: Role;
  roomType: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const isHost = role === "host";
  const hostId = host?.id;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [giftOpen, setGiftOpen] = useState(false);
  const [hearts, setHearts] = useState<FloatingHeart[]>([]);
  const [banners, setBanners] = useState<GiftBanner[]>([]);
  const [bigGift, setBigGift] = useState<GiftBanner | null>(null);
  const [tapHint, setTapHint] = useState(role === "viewer");
  const layerRef = useRef<HTMLDivElement>(null);
  const clockOffset = useRef(0);

  const queryKey = ["pkBattle", roomId];
  const { data: pk } = useQuery({
    queryKey,
    queryFn: async () => {
      const res = await getPkBattle({ data: { roomId } });
      if (res) clockOffset.current = res.serverNow - Date.now();
      return res;
    },
    refetchInterval: (q) => (q.state.data?.battle.status === "active" ? 4000 : 7000),
  });
  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["pkBattle", roomId] }),
    [queryClient, roomId],
  );

  const { data: guests } = useQuery({
    queryKey: ["liveRoomGuests", roomId],
    queryFn: () => listLiveRoomGuests({ data: { roomId } }),
    refetchInterval: 4000,
  });
  const liveGuests = (guests ?? []).filter((g) => g.status === "live");

  useEffect(() => {
    if (!tapHint) return;
    const id = setTimeout(() => setTapHint(false), 5000);
    return () => clearTimeout(id);
  }, [tapHint]);

  // --- floating hearts -------------------------------------------------------------------------
  const spawnHearts = useCallback((n: number, at?: { x: number; y: number }) => {
    const box = layerRef.current?.getBoundingClientRect();
    if (!box) return;
    const born: FloatingHeart[] = Array.from({ length: n }, () => ({
      id: nextId++,
      x: at ? at.x : box.width * (0.72 + Math.random() * 0.2),
      y: at ? at.y : box.height * (0.78 + Math.random() * 0.08),
      drift: (Math.random() - 0.5) * 60,
      tone: HEART_TONES[Math.floor(Math.random() * HEART_TONES.length)],
    }));
    setHearts((h) => [...h.slice(-40), ...born]);
    setTimeout(() => setHearts((h) => h.filter((x) => !born.includes(x))), 1600);
  }, []);

  // --- heart taps, batched to the server about once a second ----------------------------------
  const pendingTaps = useRef(new Map<string, number>());
  const flushTaps = useCallback(() => {
    const batch = [...pendingTaps.current.entries()];
    pendingTaps.current.clear();
    for (const [toUserId, count] of batch) {
      sendTaps({ data: { roomId, count, toUserId: toUserId || undefined } }).catch(() => {});
    }
  }, [roomId]);
  useEffect(() => {
    const id = setInterval(flushTaps, 1000);
    return () => {
      clearInterval(id);
      flushTaps();
    };
  }, [flushTaps]);

  const onTap = useCallback(
    (e: React.PointerEvent, toUserId: string | undefined) => {
      if (role !== "viewer") return;
      const box = layerRef.current?.getBoundingClientRect();
      if (box) spawnHearts(1, { x: e.clientX - box.left, y: e.clientY - box.top });
      const key = toUserId ?? "";
      pendingTaps.current.set(key, (pendingTaps.current.get(key) ?? 0) + 1);
      setTapHint(false);
    },
    [role, spawnHearts],
  );

  // --- live events pushed over LiveKit's data channel (functions/live.ts, wallet.ts) ----------
  const patchScores = useCallback(
    (battleId: string, round: number, scoreA: number, scoreB: number) => {
      queryClient.setQueryData<PkData | null>(["pkBattle", roomId], (old) => {
        if (!old || old.battle.id !== battleId || old.battle.round !== round) return old;
        return {
          ...old,
          battle: {
            ...old.battle,
            scoreA: Math.max(old.battle.scoreA, scoreA),
            scoreB: Math.max(old.battle.scoreB, scoreB),
          },
        };
      });
    },
    [queryClient, roomId],
  );

  const showGift = useCallback((g: Omit<GiftBanner, "id" | "count">) => {
    setBanners((list) => {
      // Same person, same gift, back to back → one banner counting up (×2, ×3…), like a combo.
      const last = list[list.length - 1];
      if (last && last.fromUserId === g.fromUserId && last.giftKey === g.giftKey) {
        return [...list.slice(0, -1), { ...last, id: nextId++, count: last.count + 1 }];
      }
      return [...list.slice(-2), { ...g, id: nextId++, count: 1 }];
    });
    if (g.coins >= BIG_GIFT_COINS) setBigGift({ ...g, id: nextId++, count: 1 });
  }, []);

  useEffect(() => {
    if (!banners.length) return;
    const id = setTimeout(() => setBanners((list) => list.slice(1)), 3200);
    return () => clearTimeout(id);
  }, [banners]);
  useEffect(() => {
    if (!bigGift) return;
    const id = setTimeout(() => setBigGift(null), 2600);
    return () => clearTimeout(id);
  }, [bigGift]);

  useDataChannel((msg) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(new TextDecoder().decode(msg.payload));
    } catch {
      return;
    }
    switch (m.kind) {
      case "pk_challenge":
      case "pk_started":
      case "pk_ended":
      case "pk_closed":
      case "pk_declined":
        invalidate();
        break;
      case "pk_score":
        patchScores(String(m.battleId), Number(m.round), Number(m.scoreA), Number(m.scoreB));
        break;
      case "hearts":
        spawnHearts(Math.min(5, Number(m.count) || 1));
        break;
      case "gift": {
        const from = (m.from ?? {}) as { name?: string; avatarUrl?: string };
        showGift({
          name: from.name ?? "",
          avatarUrl: from.avatarUrl ?? "",
          giftKey: String(m.giftKey),
          emoji: String(m.emoji),
          coins: Number(m.coins) || 0,
          fromUserId: String(m.fromUserId),
        });
        if (m.battleId) {
          patchScores(String(m.battleId), Number(m.round), Number(m.scoreA), Number(m.scoreB));
        }
        break;
      }
    }
  });

  // --- invite / accept --------------------------------------------------------------------------
  const battle = pk?.battle;
  const incoming =
    isHost && battle?.status === "pending" && pk?.mode === "pk" && pk.mySide === "B" ? pk : null;
  const outgoing = isHost && battle?.status === "pending" && pk?.mySide === "A" ? pk : null;
  const onStage = battle && (battle.status === "active" || battle.status === "ended") ? pk : null;

  const respondMutation = useMutation({
    mutationFn: (accept: boolean) =>
      respondToPkBattle({ data: { battleId: incoming!.battle.id, accept } }),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });
  const cancelMutation = useMutation({
    mutationFn: () => endPkBattle({ data: { battleId: outgoing!.battle.id } }),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });
  const duetMutation = useMutation({
    mutationFn: (guestUserId: string) => startDuetBattle({ data: { roomId, guestUserId } }),
    onSuccess: () => {
      setPickerOpen(false);
      invalidate();
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  // Who a gift from this screen goes to: in a duet the viewer picks a singer; otherwise the host
  // of the room they're watching (in a pk that's their side).
  const giftRecipients: UserBrief[] =
    onStage?.mode === "duet"
      ? ([onStage.sides.A, onStage.sides.B].filter(Boolean) as UserBrief[])
      : host
        ? [host]
        : [];

  // A "challenge to duet" room with its opponent on stage gets the battle one tap away.
  const duetOpponent = roomType === "battle" && liveGuests.length === 1 ? liveGuests[0] : null;

  return (
    <>
      {role === "viewer" && !onStage && (
        <div
          className="absolute inset-0 z-20 touch-manipulation"
          onPointerDown={(e) => onTap(e, hostId)}
        />
      )}

      {onStage && (
        <BattleStage
          pk={onStage}
          roomId={roomId}
          isHost={isHost}
          clockOffset={clockOffset}
          onTap={onTap}
          onRoundOver={invalidate}
        />
      )}

      {/* Hearts and gifts float above everything but the buttons. */}
      <div ref={layerRef} className="pointer-events-none absolute inset-0 z-[45] overflow-hidden">
        <AnimatePresence>
          {hearts.map((h) => (
            <motion.span
              key={h.id}
              className={cn("absolute", h.tone)}
              style={{ left: h.x - 14, top: h.y - 14 }}
              initial={{ opacity: 0, scale: 0.4, y: 0, x: 0 }}
              animate={{ opacity: [0, 1, 1, 0], scale: [0.4, 1.15, 1, 0.9], y: -160, x: h.drift }}
              transition={{ duration: 1.5, ease: "easeOut" }}
            >
              <Heart className="h-7 w-7 fill-current drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)]" />
            </motion.span>
          ))}
        </AnimatePresence>

        <div className="absolute bottom-24 start-3 flex w-64 max-w-[70%] flex-col gap-1.5">
          <AnimatePresence initial={false}>
            {banners.map((b) => (
              <motion.div
                key={b.id}
                layout
                initial={{ opacity: 0, x: -40 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -24 }}
                className="flex items-center gap-2 rounded-full bg-black/55 py-1 pe-3 ps-1 text-white backdrop-blur-md"
              >
                <img src={b.avatarUrl} alt="" className="h-8 w-8 rounded-full object-cover" />
                <span className="min-w-0 flex-1 truncate text-xs font-semibold">{b.name}</span>
                <GiftGlyph giftKey={b.giftKey} emoji={b.emoji} className="h-8 w-8 text-xl" />
                <motion.span
                  key={b.count}
                  initial={{ scale: 1.6 }}
                  animate={{ scale: 1 }}
                  className="font-numeric text-sm font-bold text-brand-gold"
                >
                  ×{b.count}
                </motion.span>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>

        <AnimatePresence>
          {bigGift && (
            <motion.div
              key={bigGift.id}
              className="absolute inset-0 grid place-items-center"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            >
              <motion.div
                initial={{ scale: 0.3, rotate: -12 }}
                animate={{ scale: [0.3, 1.25, 1], rotate: 0 }}
                transition={{ duration: 0.7, ease: "easeOut" }}
                className="flex flex-col items-center gap-2"
              >
                <GiftGlyph
                  giftKey={bigGift.giftKey}
                  emoji={bigGift.emoji}
                  className="h-28 w-28 rounded-3xl bg-black/40 text-6xl backdrop-blur-md [&_svg]:h-16 [&_svg]:w-16"
                />
                <span className="rounded-full bg-black/60 px-3 py-1 text-sm font-bold text-white">
                  {bigGift.name}
                </span>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {tapHint && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className="absolute inset-x-0 bottom-24 flex justify-center"
            >
              <span className="flex items-center gap-1.5 rounded-full bg-black/60 px-3 py-1.5 text-xs font-semibold text-white">
                <Heart className="h-3.5 w-3.5 fill-brand-coral text-brand-coral" />
                {t("live.tapHint")}
              </span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {isHost && !battle && (
        <button
          onClick={() =>
            duetOpponent ? duetMutation.mutate(duetOpponent.userId) : setPickerOpen(true)
          }
          disabled={duetMutation.isPending}
          className="absolute bottom-6 start-4 z-50 flex items-center gap-1.5 rounded-full bg-brand-coral px-4 py-2.5 text-xs font-bold text-white shadow-pop-coral press-scale disabled:opacity-60"
        >
          <Swords className="h-4 w-4" />
          {duetOpponent ? t("live.battleVs", { name: duetOpponent.user.name }) : t("live.battle")}
        </button>
      )}

      {outgoing && (
        <div className="absolute bottom-6 start-4 z-50 flex items-center gap-2 rounded-full bg-black/70 py-1.5 pe-1.5 ps-3 text-xs font-semibold text-white backdrop-blur-md">
          <Swords className="h-4 w-4 animate-pulse text-brand-gold" />
          {t("live.pkWaiting", { name: outgoing.otherRoom?.host?.name ?? "" })}
          <button
            onClick={() => cancelMutation.mutate()}
            disabled={cancelMutation.isPending}
            className="rounded-full bg-white/15 px-3 py-1 press-scale disabled:opacity-60"
          >
            {t("live.pkCancel")}
          </button>
        </div>
      )}

      {role === "viewer" && giftRecipients.length > 0 && (
        <button
          onClick={() => setGiftOpen(true)}
          className="absolute bottom-6 start-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-brand-coral px-5 py-2.5 text-xs font-bold text-white shadow-pop-coral press-scale"
        >
          <GiftIcon className="h-4 w-4" /> {t("live.pkSendGift")}
        </button>
      )}

      <BattlePickerSheet
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        roomId={roomId}
        stageGuests={liveGuests.map((g) => g.user)}
        onStartDuet={(id) => duetMutation.mutate(id)}
        duetPending={duetMutation.isPending}
        onInvited={invalidate}
      />

      <GiftSheet
        open={giftOpen}
        onOpenChange={setGiftOpen}
        roomId={roomId}
        recipients={giftRecipients}
      />

      <Dialog open={!!incoming} onOpenChange={(v) => !v && respondMutation.mutate(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Swords className="h-5 w-5 text-brand-gold" />
              {t("live.pkChallengeTitle")}
            </DialogTitle>
          </DialogHeader>
          <div className="flex items-center gap-3">
            {incoming?.otherRoom?.host && (
              <img
                src={incoming.otherRoom.host.avatarUrl}
                alt=""
                className="h-12 w-12 rounded-full object-cover"
              />
            )}
            <p className="text-sm text-muted-foreground">
              {t("live.pkChallengeHint", { name: incoming?.otherRoom?.host?.name ?? "" })}
            </p>
          </div>
          <DialogFooter>
            <button
              onClick={() => respondMutation.mutate(false)}
              disabled={respondMutation.isPending}
              className="rounded-full border border-border px-4 py-2.5 text-sm font-semibold press-scale disabled:opacity-60"
            >
              {t("common.cancel")}
            </button>
            <button
              onClick={() => respondMutation.mutate(true)}
              disabled={respondMutation.isPending}
              className="flex items-center justify-center gap-2 rounded-full bg-brand-coral px-4 py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale disabled:opacity-60"
            >
              <Swords className="h-4 w-4" /> {t("live.pkAccept")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function BattlePickerSheet({
  open,
  onOpenChange,
  roomId,
  stageGuests,
  onStartDuet,
  duetPending,
  onInvited,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roomId: string;
  stageGuests: UserBrief[];
  onStartDuet: (userId: string) => void;
  duetPending: boolean;
  onInvited: () => void;
}) {
  const { t } = useTranslation();
  const { data: rooms } = useQuery({
    queryKey: ["liveRooms"],
    queryFn: () => listLiveRooms(),
    enabled: open,
  });
  const others = (rooms ?? []).filter((r) => r.id !== roomId);

  const inviteMutation = useMutation({
    mutationFn: (targetRoomId: string) => invitePkBattle({ data: { roomId, targetRoomId } }),
    onSuccess: () => {
      toast.success(t("live.pkInviteSent"));
      onInvited();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  const row = (
    key: string,
    avatarUrl: string,
    name: string,
    sub: string,
    onClick: () => void,
    disabled: boolean,
  ) => (
    <button
      key={key}
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-start press-scale hover:bg-muted disabled:opacity-60"
    >
      <img src={avatarUrl} alt="" className="h-10 w-10 rounded-full object-cover" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">{name}</span>
        <span className="block truncate text-xs text-muted-foreground">{sub}</span>
      </span>
      <Swords className="h-4 w-4 text-brand-coral" />
    </button>
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="rounded-t-3xl">
        <SheetHeader>
          <SheetTitle>{t("live.battle")}</SheetTitle>
        </SheetHeader>
        <div className="mt-2 max-h-[60vh] space-y-4 overflow-y-auto">
          <section>
            <h3 className="section-label px-3 pb-1">{t("live.onYourStage")}</h3>
            {stageGuests.length === 0 ? (
              <p className="px-3 py-2 text-sm text-muted-foreground">{t("live.noStageGuests")}</p>
            ) : (
              stageGuests.map((u) =>
                row(
                  u.id,
                  u.avatarUrl,
                  u.name,
                  t("live.pkStart"),
                  () => onStartDuet(u.id),
                  duetPending,
                ),
              )
            )}
          </section>
          <section>
            <h3 className="section-label px-3 pb-1">{t("live.otherLives")}</h3>
            {others.length === 0 ? (
              <p className="px-3 py-2 text-sm text-muted-foreground">{t("live.noOneLive")}</p>
            ) : (
              others.map((r) =>
                row(
                  r.id,
                  r.host.avatarUrl,
                  r.host.name,
                  r.title,
                  () => inviteMutation.mutate(r.id),
                  inviteMutation.isPending,
                ),
              )
            )}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}

// The split stage: two halves (yours at the start side), the leading bar right under them, the
// round clock, top supporters, and the round result. Covers the room's own tile grid while up.
function BattleStage({
  pk,
  roomId,
  isHost,
  clockOffset,
  onTap,
  onRoundOver,
}: {
  pk: PkData;
  roomId: string;
  isHost: boolean;
  clockOffset: React.MutableRefObject<number>;
  onTap: (e: React.PointerEvent, toUserId: string | undefined) => void;
  onRoundOver: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { battle } = pk;
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false);
  const trackRefs = useTracks([{ source: Track.Source.Camera, withPlaceholder: false }]);

  const ended = battle.status === "ended";
  const startSide: Side = pk.mode === "pk" ? pk.mySide : "A";
  const endSide: Side = startSide === "A" ? "B" : "A";
  const score = (s: Side) => (s === "A" ? battle.scoreA : battle.scoreB);
  const wins = (s: Side) => (s === "A" ? battle.winsA : battle.winsB);
  const winner: Side | null =
    battle.scoreA === battle.scoreB ? null : battle.scoreA > battle.scoreB ? "A" : "B";

  useEffect(() => {
    if (!battle.endsAt || ended) return;
    const endsAt = new Date(battle.endsAt).getTime();
    let asked = false;
    const tick = () => {
      const left = Math.max(0, Math.ceil((endsAt - (Date.now() + clockOffset.current)) / 1000));
      setSecondsLeft(left);
      // The server settles the round on the first request after the bell — ask once, shortly after.
      if (left === 0 && !asked) {
        asked = true;
        setTimeout(onRoundOver, 800);
      }
    };
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [battle.endsAt, ended, clockOffset, onRoundOver]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["pkBattle", roomId] });
  const rematchMutation = useMutation({
    mutationFn: () => rematchPkBattle({ data: { battleId: battle.id } }),
    onSuccess: refresh,
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });
  const closeMutation = useMutation({
    mutationFn: () => endPkBattle({ data: { battleId: battle.id } }),
    onSuccess: () => {
      setConfirmClose(false);
      refresh();
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  const half = (side: Side) => {
    const user = pk.sides[side];
    const remote = pk.mode === "pk" && side !== pk.mySide;
    const trackRef = !remote ? trackRefs.find((tr) => tr.participant.identity === user?.id) : null;
    const tone = side === startSide ? "coral" : "teal";
    const result = ended ? (winner === null ? "draw" : winner === side ? "win" : "lose") : null;
    const mvp = result === "win" ? pk.supporters[side][0] : undefined;
    return (
      <div
        key={side}
        className="relative h-full w-1/2 overflow-hidden bg-neutral-900 touch-manipulation"
        onPointerDown={(e) => onTap(e, pk.mode === "duet" ? (user?.id ?? undefined) : undefined)}
      >
        {remote ? (
          pk.livekitUrl && pk.viewToken ? (
            <OpponentFeed livekitUrl={pk.livekitUrl} token={pk.viewToken} identity={user?.id} />
          ) : null
        ) : trackRef ? (
          <ParticipantTile trackRef={trackRef} className="pointer-events-none h-full w-full" />
        ) : (
          <div className="grid h-full place-items-center">
            {user && <img src={user.avatarUrl} alt="" className="h-16 w-16 rounded-full" />}
          </div>
        )}
        <span
          className={cn(
            "absolute bottom-2 start-2 max-w-[80%] truncate rounded-full px-2 py-0.5 text-[11px] font-bold text-white",
            tone === "coral" ? "bg-brand-coral/90" : "bg-brand-teal/90",
          )}
        >
          {user?.name}
        </span>
        <AnimatePresence>
          {result && (
            <motion.div
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={{ type: "spring", stiffness: 260, damping: 18 }}
              className={cn(
                "absolute inset-0 flex flex-col items-center justify-center gap-2",
                result === "lose" ? "bg-black/55" : "bg-black/25",
              )}
            >
              {result === "win" && (
                <Crown className="h-12 w-12 fill-brand-gold/30 text-brand-gold drop-shadow-lg" />
              )}
              <span
                className={cn(
                  "font-display text-3xl font-black uppercase drop-shadow-lg",
                  result === "win" && "text-brand-gold",
                  result === "lose" && "text-white/70",
                  result === "draw" && "text-white",
                )}
              >
                {t(`live.${result}`)}
              </span>
              {mvp && (
                <span className="flex items-center gap-1.5 rounded-full bg-black/60 py-0.5 pe-2 ps-0.5 text-[11px] font-semibold text-white">
                  <img src={mvp.avatarUrl} alt="" className="h-5 w-5 rounded-full object-cover" />
                  MVP · {mvp.name}
                </span>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  };

  const s = score(startSide);
  const e = score(endSide);
  const pct = s + e === 0 ? 50 : Math.min(92, Math.max(8, (s / (s + e)) * 100));
  const clock = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;
  const finalSeconds = !ended && secondsLeft > 0 && secondsLeft <= 10;
  const showWins = battle.round > 1 || battle.winsA + battle.winsB > 0;

  return (
    <div className="absolute inset-0 z-30 flex flex-col bg-neutral-950">
      <div className="flex h-16 shrink-0 items-end justify-center pb-2">
        <span className="flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-semibold text-white">
          <Swords className="h-3.5 w-3.5 text-brand-gold" />
          {t("live.round", { n: battle.round })}
          {showWins && (
            <span className="font-numeric">
              {wins(startSide)}:{wins(endSide)}
            </span>
          )}
          <span className="text-white/40">·</span>
          <span className={cn("font-numeric", finalSeconds && "text-brand-coral")}>
            {ended ? t("live.roundOver") : clock}
          </span>
        </span>
      </div>

      <div className="relative">
        <div className="flex aspect-[3/2] w-full">
          {half(startSide)}
          {half(endSide)}
        </div>
        <div className="pointer-events-none absolute inset-y-0 start-1/2 w-px -translate-x-1/2 bg-white/30 rtl:translate-x-1/2" />

        <AnimatePresence>
          {finalSeconds && (
            <motion.span
              key={secondsLeft}
              initial={{ scale: 1.8, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ opacity: 0 }}
              className="pointer-events-none absolute inset-0 grid place-items-center font-numeric text-7xl font-black text-white drop-shadow-[0_4px_16px_rgba(0,0,0,0.6)]"
            >
              {secondsLeft}
            </motion.span>
          )}
        </AnimatePresence>

        {isHost && !ended && (
          <button
            onClick={() => setConfirmClose(true)}
            aria-label={t("live.pkEnd")}
            className="absolute end-2 top-2 z-10 grid h-8 w-8 place-items-center rounded-full bg-black/60 text-white press-scale"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Who's leading: the bar moves with every gift and heart. */}
      <div className="relative flex h-7 w-full text-xs font-bold text-white">
        <motion.div
          className="flex items-center bg-brand-coral ps-2"
          animate={{ width: `${pct}%` }}
          transition={{ type: "spring", stiffness: 140, damping: 22 }}
        >
          <span className="font-numeric">{s.toLocaleString()}</span>
        </motion.div>
        <div className="flex flex-1 items-center justify-end bg-brand-teal pe-2">
          <span className="font-numeric">{e.toLocaleString()}</span>
        </div>
        <span
          className="pointer-events-none absolute top-1/2 -mt-3.5 -ms-3.5 grid h-7 w-7 place-items-center transition-[inset-inline-start] duration-500 ease-out"
          style={{ insetInlineStart: `${pct}%` }}
        >
          <Flame className="h-6 w-6 animate-pulse fill-brand-gold text-brand-gold drop-shadow" />
        </span>
      </div>

      <div className="flex justify-between gap-2 px-2 pt-2">
        <Supporters list={pk.supporters[startSide]} />
        <Supporters list={pk.supporters[endSide]} />
      </div>

      {isHost && ended && (
        <div className="mt-4 flex justify-center gap-2 px-4">
          <button
            onClick={() => rematchMutation.mutate()}
            disabled={rematchMutation.isPending}
            className="flex items-center gap-1.5 rounded-full bg-brand-coral px-5 py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale disabled:opacity-60"
          >
            <Swords className="h-4 w-4" /> {t("live.rematch")}
          </button>
          <button
            onClick={() => closeMutation.mutate()}
            disabled={closeMutation.isPending}
            className="rounded-full bg-white/10 px-5 py-2.5 text-sm font-semibold text-white press-scale disabled:opacity-60"
          >
            {t("live.pkEnd")}
          </button>
        </div>
      )}

      <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("live.pkEnd")}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t("live.closeBattleConfirm")}</p>
          <DialogFooter>
            <button
              onClick={() => setConfirmClose(false)}
              className="rounded-full border border-border px-4 py-2.5 text-sm font-semibold press-scale"
            >
              {t("common.cancel")}
            </button>
            <button
              onClick={() => closeMutation.mutate()}
              disabled={closeMutation.isPending}
              className="rounded-full bg-brand-coral px-4 py-2.5 text-sm font-bold text-white press-scale disabled:opacity-60"
            >
              {t("live.pkEnd")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const RANK_RING = ["ring-brand-gold", "ring-white/70", "ring-[oklch(0.62_0.09_55)]"];

function Supporters({ list }: { list: PkData["supporters"]["A"] }) {
  return (
    <div className="flex min-h-8 items-center gap-1.5">
      {list.map((s, i) => (
        <div key={s.userId} className="relative" title={`${s.name} · ${s.coins}`}>
          <img
            src={s.avatarUrl}
            alt=""
            className={cn("h-8 w-8 rounded-full object-cover ring-2", RANK_RING[i])}
          />
          <span className="absolute -bottom-1 start-1/2 -translate-x-1/2 rounded-full bg-black/80 px-1 font-numeric text-[9px] font-bold text-white rtl:translate-x-1/2">
            {i + 1}
          </span>
        </div>
      ))}
    </div>
  );
}

// A lightweight, subscribe-only second LiveKit connection to the paired room, so this room's
// screen shows the opposing host's camera and plays their voice alongside its own — there's no
// server-side compositing, so the split-screen is assembled client-side out of two connections.
// A bare Room + manual track.attach() rather than a second nested <LiveKitRoom> provider.
function OpponentFeed({
  livekitUrl,
  token,
  identity,
}: {
  livekitUrl: string;
  token: string;
  identity: string | undefined;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const room = new Room();
    const audioBox = audioBoxRef.current;
    let disposed = false;

    const take = (track: RemoteTrack, who: string) => {
      if (track.kind === Track.Kind.Video) {
        if (track.source !== Track.Source.Camera) return;
        if (identity && who !== identity) return;
        if (videoRef.current) track.attach(videoRef.current);
      } else if (track.kind === Track.Kind.Audio) {
        audioBox?.appendChild(track.attach());
      }
    };

    const onTrackSubscribed = (
      track: RemoteTrack,
      _pub: unknown,
      participant: { identity: string },
    ) => take(track, participant.identity);
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);

    room
      .connect(livekitUrl, token)
      .then(() => {
        if (disposed) return;
        room.remoteParticipants.forEach((p) => {
          p.trackPublications.forEach((pub) => {
            if (pub.track) take(pub.track as RemoteTrack, p.identity);
          });
        });
      })
      .catch(() => {});

    return () => {
      disposed = true;
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.remoteParticipants.forEach((p) =>
        p.trackPublications.forEach((pub) => pub.track?.detach()),
      );
      room.disconnect();
      if (audioBox) audioBox.innerHTML = "";
    };
  }, [livekitUrl, token, identity]);

  return (
    <div className="relative h-full w-full">
      <video ref={videoRef} autoPlay playsInline className="h-full w-full object-cover" />
      <div ref={audioBoxRef} hidden />
    </div>
  );
}

function GiftSheet({
  open,
  onOpenChange,
  roomId,
  recipients,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roomId: string;
  recipients: UserBrief[];
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [toId, setToId] = useState<string | undefined>(recipients[0]?.id);
  const [sentKey, setSentKey] = useState<{ id: string; n: number } | null>(null);
  const to = recipients.find((r) => r.id === toId) ?? recipients[0];

  const { data: catalog } = useQuery({
    queryKey: ["giftCatalog"],
    queryFn: () => listGiftCatalog(),
    enabled: open,
  });
  const { data: wallet } = useQuery({
    queryKey: ["wallet"],
    queryFn: () => getWallet(),
    enabled: open,
  });
  const sorted = [...(catalog ?? [])].sort((a, b) => a.coins - b.coins);

  const giftMutation = useMutation({
    mutationFn: (giftId: string) => sendGift({ data: { toUserId: to!.id, giftId, roomId } }),
    onSuccess: (_r, giftId) => {
      setSentKey((k) => ({ id: giftId, n: (k?.id === giftId ? k.n : 0) + 1 }));
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
    },
    onError: (e: Error) => {
      if (e.message === "notEnoughCoins") {
        toast.error(translateServerError(e.message), {
          action: { label: t("live.topUp"), onClick: () => navigate({ to: "/wallet" }) },
        });
      } else {
        toast.error(translateServerError(e.message));
      }
    },
  });

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="rounded-t-3xl">
        <SheetHeader>
          <SheetTitle>{t("live.pkSendGift")}</SheetTitle>
        </SheetHeader>

        {recipients.length > 1 && (
          <div className="mt-2 flex gap-2">
            {recipients.map((r, i) => (
              <button
                key={r.id}
                onClick={() => setToId(r.id)}
                className={cn(
                  "flex flex-1 items-center gap-2 rounded-2xl border-2 p-2 text-start press-scale",
                  to?.id === r.id
                    ? i === 0
                      ? "border-brand-coral bg-brand-coral/10"
                      : "border-brand-teal bg-brand-teal/10"
                    : "border-border",
                )}
              >
                <img src={r.avatarUrl} alt="" className="h-8 w-8 rounded-full object-cover" />
                <span className="truncate text-sm font-semibold">{r.name}</span>
              </button>
            ))}
          </div>
        )}

        <div className="mt-3 grid grid-cols-4 gap-2">
          {sorted.map((g) => (
            <button
              key={g.id}
              onClick={() => giftMutation.mutate(g.id)}
              disabled={giftMutation.isPending || !to}
              className="relative flex flex-col items-center gap-1 rounded-2xl border border-border bg-card p-2.5 press-scale disabled:opacity-60"
            >
              <GiftGlyph giftKey={g.key} emoji={g.emoji} />
              <span className="flex items-center gap-0.5 font-numeric text-[11px] text-brand-gold">
                <Coins className="h-3 w-3" />
                {g.coins.toLocaleString()}
              </span>
              <AnimatePresence>
                {sentKey?.id === g.id && (
                  <motion.span
                    key={sentKey.n}
                    initial={{ opacity: 1, y: 0, scale: 1.2 }}
                    animate={{ opacity: 0, y: -28, scale: 1 }}
                    transition={{ duration: 0.9 }}
                    className="pointer-events-none absolute top-1 font-numeric text-sm font-bold text-brand-coral"
                  >
                    ×{sentKey.n}
                  </motion.span>
                )}
              </AnimatePresence>
            </button>
          ))}
        </div>

        <div className="mt-4 flex items-center justify-between rounded-2xl bg-muted px-4 py-2.5 text-sm">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Coins className="h-4 w-4 text-brand-gold" />
            {t("live.balance")}{" "}
            <span className="font-numeric font-bold text-foreground">
              {(wallet?.balance ?? 0).toLocaleString()}
            </span>
          </span>
          <button
            onClick={() => navigate({ to: "/wallet" })}
            className="rounded-full bg-brand-coral px-3 py-1.5 text-xs font-bold text-white press-scale"
          >
            {t("live.topUp")}
          </button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
