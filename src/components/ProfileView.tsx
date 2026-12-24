import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import {
  Settings,
  BadgeCheck,
  MessageSquare,
  Share2,
  X,
  Youtube,
  Music2,
  Disc3,
  Ticket,
  BookOpen,
  Globe,
  Instagram,
  Plus,
  Trash2,
  CalendarDays,
  MapPin,
  MoreVertical,
  Play,
  Swords,
  ShieldCheck,
  ChevronLeft,
  Video,
  Mic,
} from "lucide-react";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { motion } from "framer-motion";
import { AppShell } from "@/components/AppShell";
import { TopBar } from "@/components/TopBar";
import { PostCoverBg } from "@/components/PostCoverBg";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { getProfileByHandle, listUserPosts, updateProfile } from "@/functions/profile";
import { PostActionsSheet } from "@/components/PostActionsSheet";
import { PostViewerDialog } from "@/components/PostViewerDialog";
import {
  updateArtistLinks,
  listArtistSongs,
  addArtistSong,
  deleteArtistSong,
  listArtistShows,
  addArtistShow,
  deleteArtistShow,
} from "@/functions/artist";
import { listUserCompetitionEntries } from "@/functions/competitions";
import { toggleFollow, listMyDrafts } from "@/functions/posts";
import { getOrCreateConversation } from "@/functions/messages";
import { challengeToDuet } from "@/functions/live";
import { translateServerError } from "@/lib/i18n";
import { smartUploadMedia } from "@/lib/blob-upload";
import { logout } from "@/functions/auth";
import { formatCount } from "@/lib/mock-data";
import { shareContent } from "@/lib/share";
import { DRAFT_TTL_DAYS, draftDaysLeft } from "@/lib/drafts";
import { BLANK_POSTER } from "@/lib/video-poster";

const tabs = ["videos", "songs", "covers", "drafts", "live", "competitions", "about"] as const;

export function ProfileView({ handle }: { handle: string }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<(typeof tabs)[number]>("videos");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [duelConfirmOpen, setDuelConfirmOpen] = useState(false);
  const [actionsFor, setActionsFor] = useState<PostRow | null>(null);
  // Tapping a grid tile opens it full-screen through PostViewerDialog — real video playback for
  // camera takes (the grid tile itself only ever shows a muted, controls-less frame), or cover +
  // audio otherwise, with the post's own options reachable right on top of it.
  const [viewingPost, setViewingPost] = useState<PostRow | null>(null);

  const { data: profile } = useQuery({
    queryKey: ["profile", handle],
    queryFn: () => getProfileByHandle({ data: { handle } }),
  });
  const { data: posts } = useQuery({
    queryKey: ["userPosts", handle],
    queryFn: () => listUserPosts({ data: { handle } }),
  });
  const { data: entries } = useQuery({
    queryKey: ["userCompetitionEntries", handle],
    queryFn: () => listUserCompetitionEntries({ data: { handle } }),
    enabled: tab === "competitions",
  });
  const { data: drafts } = useQuery({
    queryKey: ["myDrafts"],
    queryFn: () => listMyDrafts(),
    enabled: tab === "drafts" && !!profile?.isMe,
  });
  const isArtist = profile?.accountType === "artist";
  const { data: artistSongs } = useQuery({
    queryKey: ["artistSongs", handle],
    queryFn: () => listArtistSongs({ data: { handle } }),
    enabled: tab === "about" && isArtist,
  });
  const { data: artistShows } = useQuery({
    queryKey: ["artistShows", handle],
    queryFn: () => listArtistShows({ data: { handle } }),
    enabled: tab === "about" && isArtist,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["profile", handle] });
  const invalidateSongs = () =>
    queryClient.invalidateQueries({ queryKey: ["artistSongs", handle] });
  const invalidateShows = () =>
    queryClient.invalidateQueries({ queryKey: ["artistShows", handle] });

  const addSongMutation = useMutation({
    mutationFn: (input: { title: string; releaseYear?: number }) => addArtistSong({ data: input }),
    onSuccess: () => {
      invalidateSongs();
      toast.success(t("profile.artist.songAdded"));
    },
  });
  const deleteSongMutation = useMutation({
    mutationFn: (id: string) => deleteArtistSong({ data: { id } }),
    onSuccess: invalidateSongs,
  });
  const addShowMutation = useMutation({
    mutationFn: (input: { title: string; venue?: string; city?: string; ticketUrl?: string }) =>
      addArtistShow({ data: input }),
    onSuccess: () => {
      invalidateShows();
      toast.success(t("profile.artist.showAdded"));
    },
  });
  const deleteShowMutation = useMutation({
    mutationFn: (id: string) => deleteArtistShow({ data: { id } }),
    onSuccess: invalidateShows,
  });

  const followMutation = useMutation({
    mutationFn: () => toggleFollow({ data: { userId: profile!.id } }),
    onSuccess: invalidate,
  });

  const messageMutation = useMutation({
    mutationFn: () => getOrCreateConversation({ data: { otherUserId: profile!.id } }),
    onSuccess: (conversation) =>
      navigate({ to: "/messages/$conversationId", params: { conversationId: conversation.id } }),
  });

  const duelMutation = useMutation({
    mutationFn: () => challengeToDuet({ data: { opponentId: profile!.id } }),
    onSuccess: (res) => {
      sessionStorage.setItem(
        `sona-live-host-${res.room.id}`,
        JSON.stringify({
          token: res.token,
          livekitUrl: res.livekitUrl,
          type: res.room.type,
          host: res.host,
        }),
      );
      toast.success(t("profile.duetChallengeSent", { name: profile!.name }));
      navigate({ to: "/live/$roomId", params: { roomId: res.room.id } });
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  if (!profile) {
    return (
      <AppShell width="wide">
        <TopBar />
      </AppShell>
    );
  }

  const shownPosts =
    tab === "songs"
      ? posts?.filter((p) => p.type === "original" || p.type === "cover")
      : tab === "covers"
        ? posts?.filter((p) => p.type === "cover")
        : tab === "videos"
          ? posts
          : [];

  return (
    <AppShell width="wide">
      <TopBar />
      <div className="relative">
        <div className="flex items-center justify-end gap-2 px-4 pt-2">
          {profile.isMe && (
            <>
              {profile.role === "admin" && (
                <Link
                  to="/admin"
                  className="grid h-11 w-11 place-items-center rounded-full text-foreground/80 transition-colors hover:bg-muted hover:text-foreground press-scale"
                  aria-label="Admin"
                >
                  <ShieldCheck className="h-5 w-5" />
                </Link>
              )}
              <button
                onClick={async () => {
                  const url = `${window.location.origin}/profile/${profile.handle}`;
                  const result = await shareContent({ title: profile.name, url });
                  if (result === "copied") toast.success(t("profile.linkCopied"));
                }}
                aria-label={t("common.share")}
                className="grid h-11 w-11 place-items-center rounded-full text-foreground/80 transition-colors hover:bg-muted hover:text-foreground press-scale"
              >
                <Share2 className="h-5 w-5" />
              </button>
              <button
                onClick={() => setSettingsOpen(true)}
                aria-label={t("profile.edit")}
                className="grid h-11 w-11 place-items-center rounded-full text-foreground/80 transition-colors hover:bg-muted hover:text-foreground press-scale"
              >
                <Settings className="h-5 w-5" />
              </button>
            </>
          )}
        </div>

        <div className="flex flex-col items-center px-6 text-center">
          <motion.img
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: "spring", stiffness: 300, damping: 22 }}
            src={profile.avatarUrl}
            alt=""
            className="h-24 w-24 rounded-full ring-2 ring-border"
          />
          <div className="mt-3 flex items-center gap-1">
            <h1 className="font-display text-xl font-bold">{profile.name}</h1>
            {profile.verified && <BadgeCheck className="h-5 w-5 text-accent" />}
          </div>
          <p className="text-sm text-muted-foreground">
            <bdi>@{profile.handle}</bdi>
            {profile.verified ? ` · ${t("profile.verified")}` : ""}
          </p>
          {profile.bio && <p className="bidi-auto mt-2 max-w-xs text-sm">{profile.bio}</p>}

          <div className="mt-4 flex items-center justify-center gap-6">
            <Stat n={profile.followingCount} k={t("profile.following")} delay={0} />
            <Stat n={profile.followerCount} k={t("profile.followers")} delay={0.05} />
            <Stat n={profile.likesTotal} k={t("profile.likes")} delay={0.1} />
          </div>

          {profile.isMe ? (
            <motion.button
              whileTap={{ scale: 0.97 }}
              onClick={() => setSettingsOpen(true)}
              className="mt-5 h-11 w-full max-w-xs rounded-xl border border-[var(--hairline-strong)] text-sm font-semibold transition-colors hover:bg-card press-scale"
            >
              {t("profile.edit")}
            </motion.button>
          ) : (
            <div className="mt-5 flex w-full max-w-xs items-center justify-center gap-2">
              <motion.button
                whileTap={{ scale: 0.96 }}
                whileHover={{ scale: 1.01 }}
                transition={{ type: "spring", stiffness: 420, damping: 24 }}
                onClick={() => followMutation.mutate()}
                className={`h-11 flex-1 rounded-xl text-sm font-bold ${
                  profile.isFollowing
                    ? "border border-border bg-card text-foreground"
                    : "bg-brand-coral text-white shadow-pop-coral"
                }`}
              >
                {profile.isFollowing ? t("common.following") : t("common.follow")}
              </motion.button>
              <motion.button
                whileTap={{ scale: 0.92 }}
                whileHover={{ scale: 1.05 }}
                transition={{ type: "spring", stiffness: 420, damping: 24 }}
                onClick={() => messageMutation.mutate()}
                aria-label={t("nav.messages")}
                className="grid h-11 w-11 place-items-center rounded-xl border border-border bg-card"
              >
                <MessageSquare className="h-4 w-4" />
              </motion.button>
              <motion.button
                whileTap={{ scale: 0.92 }}
                whileHover={{ scale: 1.05 }}
                transition={{ type: "spring", stiffness: 420, damping: 24 }}
                onClick={() => setDuelConfirmOpen(true)}
                disabled={duelMutation.isPending}
                title={t("profile.challengeToDuet")}
                aria-label={t("profile.challengeToDuet")}
                className="grid h-11 w-11 place-items-center rounded-xl border border-border bg-card text-brand-gold disabled:opacity-60"
              >
                <Swords className="h-4 w-4" />
              </motion.button>
              <motion.button
                whileTap={{ scale: 0.92 }}
                whileHover={{ scale: 1.05 }}
                transition={{ type: "spring", stiffness: 420, damping: 24 }}
                onClick={async () => {
                  const url = `${window.location.origin}/profile/${profile.handle}`;
                  const result = await shareContent({ title: profile.name, url });
                  if (result === "copied") toast.success(t("profile.linkCopied"));
                }}
                aria-label={t("common.share")}
                className="grid h-11 w-11 place-items-center rounded-xl border border-border bg-card"
              >
                <Share2 className="h-4 w-4" />
              </motion.button>
            </div>
          )}

          {isArtist && <ArtistLinksRow links={profile.artistLinks} />}
        </div>

        <div className="mt-6 flex gap-1 overflow-x-auto border-b border-border px-2 no-scrollbar">
          {tabs
            .filter((k) => k !== "drafts" || profile.isMe)
            .map((k) => (
              <button
                key={k}
                onClick={() => setTab(k)}
                className={`relative shrink-0 px-3 py-3 text-sm font-semibold transition-colors duration-150 ${
                  tab === k ? "text-foreground" : "text-muted-foreground"
                }`}
              >
                {t(`profile.${k}`)}
                {tab === k && (
                  <motion.span
                    layoutId="profile-tab-underline"
                    className="absolute inset-x-2 -bottom-0.5 h-0.5 rounded-full bg-foreground"
                    transition={{ type: "spring", stiffness: 500, damping: 32 }}
                  />
                )}
              </button>
            ))}
        </div>

        {tab === "about" ? (
          <div className="p-4 text-sm">
            <h3 className="font-semibold">{t("profile.about")}</h3>
            <p className="bidi-auto mt-1 text-muted-foreground">
              {profile.bio || t("profile.noBioYet")}
            </p>
            {profile.voiceType && (
              <p className="mt-2 text-muted-foreground">
                {profile.voiceType}
                {profile.country ? ` · ${profile.country}` : ""}
              </p>
            )}
            {profile.openToLabel && (
              <p className="mt-2 text-accent">{t("profile.openToLabelOffers")}</p>
            )}

            {isArtist && (
              <ArtistDiscography
                songs={artistSongs}
                canEdit={!!profile.isMe}
                onAdd={(input) => addSongMutation.mutate(input)}
                onDelete={(id) => deleteSongMutation.mutate(id)}
              />
            )}

            {isArtist && (
              <ArtistShows
                shows={artistShows}
                canEdit={!!profile.isMe}
                onAdd={(input) => addShowMutation.mutate(input)}
                onDelete={(id) => deleteShowMutation.mutate(id)}
              />
            )}
          </div>
        ) : tab === "live" ? (
          <div className="p-6 text-center text-sm text-muted-foreground">
            {t("profile.noLiveSessions")}
          </div>
        ) : tab === "drafts" ? (
          // Every take not yet published waits here for DRAFT_TTL_DAYS and opens straight into
          // Studio's editing view.
          <div className="p-4">
            {drafts?.length === 0 ? (
              <p className="text-center text-sm text-muted-foreground">{t("profile.noDrafts")}</p>
            ) : (
              drafts && (
                <>
                  <p className="section-label mb-2 px-1">
                    {t("profile.draftsNote", { days: DRAFT_TTL_DAYS })}
                  </p>
                  <div className="list-group shadow-pop">
                    {drafts.map((d) => {
                      const daysLeft = draftDaysLeft(d.createdAt);
                      const title =
                        d.songTitle ||
                        (d.title && d.title !== "Untitled recording"
                          ? d.title
                          : t("profile.untitledDraft"));
                      return (
                        <Link
                          key={d.id}
                          to="/studio"
                          search={{ draftId: d.id, edit: 1 }}
                          className="flex items-center gap-3 p-3 transition-colors hover:bg-muted/40"
                        >
                          <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-[var(--surface-sunken)]">
                            {d.videoUrl ? (
                              <video
                                src={`${d.videoUrl}#t=0.5`}
                                muted
                                playsInline
                                preload="metadata"
                                aria-hidden
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <PostCoverBg
                                hue={d.hue}
                                seed={d.id}
                                imageUrl={d.coverUrl || d.artistImageUrl || undefined}
                              />
                            )}
                            <span className="absolute bottom-1 end-1 grid h-5 w-5 place-items-center rounded-full bg-black/60 text-white">
                              {d.videoUrl ? (
                                <Video className="h-3 w-3" />
                              ) : (
                                <Mic className="h-3 w-3" />
                              )}
                            </span>
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="bidi-auto line-clamp-1 text-sm font-semibold">{title}</p>
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              {new Date(d.createdAt).toLocaleDateString(i18n.language, {
                                day: "numeric",
                                month: "short",
                              })}
                              {" · "}
                              <span
                                className={daysLeft <= 5 ? "font-semibold text-brand-gold" : ""}
                              >
                                {daysLeft <= 1
                                  ? t("profile.draftLastDay")
                                  : t("profile.draftDaysLeft", { n: daysLeft })}
                              </span>
                            </p>
                          </div>
                          <span className="flex shrink-0 items-center gap-0.5 text-xs font-semibold text-brand-coral">
                            {t("profile.editInStudio")}
                            <ChevronLeft className="h-4 w-4 ltr:-scale-x-100" />
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                </>
              )
            )}
          </div>
        ) : tab === "competitions" ? (
          <div className="space-y-2 p-4">
            {entries?.length === 0 && (
              <p className="text-center text-sm text-muted-foreground">
                {t("profile.noCompetitionEntries")}
              </p>
            )}
            {entries?.map((e) => (
              <Link
                key={e.id}
                to="/competitions/$id"
                params={{ id: e.competitionId }}
                className="flex items-center justify-between rounded-2xl border border-border bg-card p-3 shadow-pop hover-lift"
              >
                <span className="text-sm font-semibold">{e.competitionTitle}</span>
                <span className="text-xs text-muted-foreground">
                  {t("comp.votesCount", { n: e.votesCount })}
                </span>
              </Link>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1 p-1 lg:grid-cols-5 lg:gap-2">
            {shownPosts?.length === 0 && (
              <p className="col-span-3 py-6 text-center text-sm text-muted-foreground">
                {t("profile.nothingHereYet")}
              </p>
            )}
            {shownPosts?.map((p) => (
              <div
                key={p.id}
                role="button"
                onClick={() => setViewingPost(p)}
                className="press-scale relative aspect-[3/4] cursor-pointer overflow-hidden"
              >
                {p.videoUrl ? (
                  <video
                    src={p.videoUrl}
                    poster={p.coverUrl || BLANK_POSTER}
                    muted
                    playsInline
                    preload="metadata"
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                ) : (
                  <PostCoverBg hue={p.hue} seed={p.id} imageUrl={p.coverUrl} />
                )}
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="grid h-9 w-9 place-items-center rounded-full bg-black/50 backdrop-blur-sm">
                    <Play className="h-4 w-4 fill-white text-white" />
                  </span>
                </div>
                {profile.isMe && (
                  <button
                    aria-label={t("profile.postActions.title")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActionsFor(p);
                    }}
                    className="absolute right-1.5 top-1.5 rounded-full bg-black/50 p-1"
                  >
                    <MoreVertical className="h-3.5 w-3.5 text-white" />
                  </button>
                )}
                <div className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/80 to-transparent p-1.5 text-[10px] font-semibold text-white">
                  <Play className="h-3 w-3 fill-white" />
                  {formatCount(p.likesCount)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <PostViewerDialog
        post={viewingPost}
        isMe={profile.isMe}
        onClose={() => setViewingPost(null)}
        onOptions={(p) => setActionsFor(p)}
      />

      {profile.isMe && (
        <>
          <SettingsSheet
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            profile={profile}
          />
          <PostActionsSheet post={actionsFor} handle={handle} onClose={() => setActionsFor(null)} />
        </>
      )}

      {!profile.isMe && (
        <Dialog open={duelConfirmOpen} onOpenChange={setDuelConfirmOpen}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Swords className="h-5 w-5 text-brand-gold" />
                {t("profile.challengeToDuet")}
              </DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              {t("profile.challengeToDuetHint", { name: profile.name })}
            </p>
            <DialogFooter>
              <button
                onClick={() => {
                  setDuelConfirmOpen(false);
                  duelMutation.mutate();
                }}
                disabled={duelMutation.isPending}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-coral py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale disabled:opacity-60"
              >
                <Swords className="h-4 w-4" />
                {duelMutation.isPending
                  ? t("profile.sendingChallenge")
                  : t("profile.sendChallenge")}
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </AppShell>
  );
}

function Stat({ n, k, delay = 0 }: { n: number; k: string; delay?: number }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 6, scale: 0.9 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 420, damping: 26, delay }}
      className="text-center"
    >
      <p className="font-numeric text-xl font-bold">{formatCount(n)}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{k}</p>
    </motion.div>
  );
}

type Profile = NonNullable<Awaited<ReturnType<typeof getProfileByHandle>>>;
type ArtistSongList = Awaited<ReturnType<typeof listArtistSongs>>;
type ArtistShowList = Awaited<ReturnType<typeof listArtistShows>>;
type PostRow = Awaited<ReturnType<typeof listUserPosts>>[number];

function ArtistLinksRow({ links }: { links: Profile["artistLinks"] }) {
  const { t } = useTranslation();
  if (!links) return null;

  const pills = [
    {
      label: t("profile.artist.spotify"),
      icon: <Music2 className="h-3.5 w-3.5" />,
      url: links.spotifyUrl,
    },
    {
      label: t("profile.artist.youtube"),
      icon: <Youtube className="h-3.5 w-3.5" />,
      url: links.youtubeUrl,
    },
    {
      label: t("profile.artist.appleMusic"),
      icon: <Disc3 className="h-3.5 w-3.5" />,
      url: links.appleMusicUrl,
    },
    {
      label: t("profile.artist.soundcloud"),
      icon: <Music2 className="h-3.5 w-3.5" />,
      url: links.soundcloudUrl,
    },
    {
      label: t("profile.artist.instagram"),
      icon: <Instagram className="h-3.5 w-3.5" />,
      url: links.instagramUrl,
    },
    {
      label: t("profile.artist.tiktok"),
      icon: <Disc3 className="h-3.5 w-3.5" />,
      url: links.tiktokUrl,
    },
    {
      label: t("profile.artist.website"),
      icon: <Globe className="h-3.5 w-3.5" />,
      url: links.websiteUrl,
    },
    {
      label: t("profile.artist.wikipedia"),
      icon: <BookOpen className="h-3.5 w-3.5" />,
      url: links.wikipediaUrl,
    },
  ].filter((p) => p.url);

  if (pills.length === 0 && !links.ticketsUrl && !links.genre && !links.label) return null;

  return (
    <div className="mt-5 w-full max-w-sm text-center">
      {(links.genre || links.label) && (
        <p className="text-xs text-muted-foreground">
          {[links.genre, links.label].filter(Boolean).join(" · ")}
        </p>
      )}
      {pills.length > 0 && (
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          {pills.map((p) => (
            <a
              key={p.label}
              href={p.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-8 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-xs font-semibold transition-colors hover:border-[var(--hairline-strong)] press-scale"
            >
              {p.icon}
              {p.label}
            </a>
          ))}
        </div>
      )}
      {links.ticketsUrl && (
        <a
          href={links.ticketsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-[var(--hairline-strong)] px-4 text-sm font-semibold transition-colors hover:bg-card press-scale"
        >
          <Ticket className="h-4 w-4 text-brand-gold" />
          {t("profile.artist.buyTickets")}
        </a>
      )}
    </div>
  );
}

function ArtistDiscography({
  songs,
  canEdit,
  onAdd,
  onDelete,
}: {
  songs: ArtistSongList | undefined;
  canEdit: boolean;
  onAdd: (input: { title: string; releaseYear?: number }) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");

  return (
    <div className="mt-5">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">{t("profile.artist.songs")}</h3>
        {canEdit && (
          <button
            onClick={() => setOpen(true)}
            className="flex items-center gap-1 text-xs font-semibold text-accent"
          >
            <Plus className="h-3.5 w-3.5" /> {t("profile.artist.addSong")}
          </button>
        )}
      </div>
      {(!songs || songs.length === 0) && (
        <p className="mt-1 text-muted-foreground">{t("profile.artist.noSongs")}</p>
      )}
      <div className="mt-2 space-y-2">
        {songs?.map((s) => (
          <div
            key={s.id}
            className="flex items-center justify-between rounded-2xl border border-border bg-card p-3 shadow-pop"
          >
            <div>
              <p className="text-sm font-semibold">{s.title}</p>
              {s.releaseYear ? (
                <p className="text-xs text-muted-foreground">{s.releaseYear}</p>
              ) : null}
              <div className="mt-1 flex gap-2">
                {s.spotifyUrl && (
                  <a href={s.spotifyUrl} target="_blank" rel="noopener noreferrer">
                    <Music2 className="h-4 w-4 text-muted-foreground" />
                  </a>
                )}
                {s.youtubeUrl && (
                  <a href={s.youtubeUrl} target="_blank" rel="noopener noreferrer">
                    <Youtube className="h-4 w-4 text-muted-foreground" />
                  </a>
                )}
                {s.appleMusicUrl && (
                  <a href={s.appleMusicUrl} target="_blank" rel="noopener noreferrer">
                    <Disc3 className="h-4 w-4 text-muted-foreground" />
                  </a>
                )}
              </div>
            </div>
            {canEdit && (
              <button onClick={() => onDelete(s.id)} className="shrink-0 text-muted-foreground">
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        ))}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("profile.artist.addSong")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("profile.artist.songTitlePlaceholder")}
            />
            <Input
              value={year}
              onChange={(e) => setYear(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder={t("profile.artist.yearPlaceholder")}
              inputMode="numeric"
            />
          </div>
          <DialogFooter>
            <button
              onClick={() => {
                if (!title.trim()) return;
                onAdd({ title, releaseYear: year ? Number(year) : undefined });
                setTitle("");
                setYear("");
                setOpen(false);
              }}
              className="w-full rounded-full bg-brand-coral py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale"
            >
              {t("common.save")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ArtistShows({
  shows,
  canEdit,
  onAdd,
  onDelete,
}: {
  shows: ArtistShowList | undefined;
  canEdit: boolean;
  onAdd: (input: { title: string; venue?: string; city?: string; ticketUrl?: string }) => void;
  onDelete: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [venue, setVenue] = useState("");
  const [city, setCity] = useState("");
  const [ticketUrl, setTicketUrl] = useState("");

  return (
    <div className="mt-5">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">{t("profile.artist.shows")}</h3>
        {canEdit && (
          <button
            onClick={() => setOpen(true)}
            className="flex items-center gap-1 text-xs font-semibold text-accent"
          >
            <Plus className="h-3.5 w-3.5" /> {t("profile.artist.addShow")}
          </button>
        )}
      </div>
      {(!shows || shows.length === 0) && (
        <p className="mt-1 text-muted-foreground">{t("profile.artist.noShows")}</p>
      )}
      <div className="mt-2 space-y-2">
        {shows?.map((s) => (
          <div
            key={s.id}
            className="flex items-center justify-between rounded-2xl border border-border bg-card p-3 shadow-pop"
          >
            <div>
              <p className="text-sm font-semibold">{s.title}</p>
              {(s.venue || s.city) && (
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <MapPin className="h-3 w-3" />
                  {[s.venue, s.city].filter(Boolean).join(" · ")}
                </p>
              )}
              {s.showDate && (
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <CalendarDays className="h-3 w-3" />
                  {new Date(s.showDate).toLocaleDateString(`${i18n.language}-u-nu-latn`)}
                </p>
              )}
              {s.ticketUrl && (
                <a
                  href={s.ticketUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-accent"
                >
                  <Ticket className="h-3 w-3" /> {t("profile.artist.buyTickets")}
                </a>
              )}
            </div>
            {canEdit && (
              <button onClick={() => onDelete(s.id)} className="shrink-0 text-muted-foreground">
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        ))}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("profile.artist.addShow")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("profile.artist.showTitlePlaceholder")}
            />
            <div className="grid grid-cols-2 gap-2">
              <Input
                value={venue}
                onChange={(e) => setVenue(e.target.value)}
                placeholder={t("profile.artist.venuePlaceholder")}
              />
              <Input
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder={t("profile.artist.cityPlaceholder")}
              />
            </div>
            <Input
              value={ticketUrl}
              onChange={(e) => setTicketUrl(e.target.value)}
              placeholder={t("profile.artist.ticketsPlaceholder")}
            />
          </div>
          <DialogFooter>
            <button
              onClick={() => {
                if (!title.trim()) return;
                onAdd({ title, venue, city, ticketUrl });
                setTitle("");
                setVenue("");
                setCity("");
                setTicketUrl("");
                setOpen(false);
              }}
              className="w-full rounded-full bg-brand-coral py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale"
            >
              {t("common.save")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SettingsSheet({
  open,
  onClose,
  profile,
}: {
  open: boolean;
  onClose: () => void;
  profile: Profile;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState(profile.name);
  const [bio, setBio] = useState(profile.bio);
  const [voiceType, setVoiceType] = useState(profile.voiceType);
  const [country, setCountry] = useState(profile.country);
  const [openToLabel, setOpenToLabel] = useState(profile.openToLabel);
  const [avatarUrl, setAvatarUrl] = useState<string | undefined>(undefined);
  const [isArtistAccount, setIsArtistAccount] = useState(profile.accountType === "artist");
  const [artistLinks, setArtistLinks] = useState({
    genre: profile.artistLinks?.genre ?? "",
    label: profile.artistLinks?.label ?? "",
    spotifyUrl: profile.artistLinks?.spotifyUrl ?? "",
    youtubeUrl: profile.artistLinks?.youtubeUrl ?? "",
    appleMusicUrl: profile.artistLinks?.appleMusicUrl ?? "",
    soundcloudUrl: profile.artistLinks?.soundcloudUrl ?? "",
    instagramUrl: profile.artistLinks?.instagramUrl ?? "",
    tiktokUrl: profile.artistLinks?.tiktokUrl ?? "",
    websiteUrl: profile.artistLinks?.websiteUrl ?? "",
    wikipediaUrl: profile.artistLinks?.wikipediaUrl ?? "",
    ticketsUrl: profile.artistLinks?.ticketsUrl ?? "",
  });
  const setArtistLink =
    (key: keyof typeof artistLinks) => (e: React.ChangeEvent<HTMLInputElement>) =>
      setArtistLinks((prev) => ({ ...prev, [key]: e.target.value }));
  const fileRef = useRef<HTMLInputElement | null>(null);

  const avatarMutation = useMutation({
    mutationFn: async (file: File) => {
      const { url } = await smartUploadMedia(file, file.name);
      return url;
    },
    onSuccess: setAvatarUrl,
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      await updateProfile({
        data: {
          name,
          bio,
          avatarUrl,
          voiceType,
          country,
          openToLabel,
          accountType: isArtistAccount ? "artist" : "user",
        },
      });
      if (isArtistAccount) await updateArtistLinks({ data: artistLinks });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["profile", profile.handle] });
      toast.success(t("profile.updated"));
      onClose();
    },
  });

  const logoutMutation = useMutation({
    mutationFn: () => logout(),
    onSuccess: () => {
      queryClient.setQueryData(["currentUser"], null);
      navigate({ to: "/login" });
    },
  });

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-3xl">
        <SheetHeader>
          <SheetTitle>{t("profile.edit")}</SheetTitle>
        </SheetHeader>
        <div className="mt-3 space-y-3">
          <div className="flex items-center gap-3">
            <img src={avatarUrl ?? profile.avatarUrl} className="h-16 w-16 rounded-full" alt="" />
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) avatarMutation.mutate(file);
              }}
            />
            <button
              onClick={() => fileRef.current?.click()}
              className="rounded-full border border-border bg-card px-3 py-1.5 text-xs font-semibold shadow-pop press-scale"
            >
              {t("profile.changePhoto")}
            </button>
          </div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="input"
            placeholder={t("profile.namePlaceholder")}
          />
          <textarea
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            rows={3}
            className="input"
            placeholder={t("profile.bioPlaceholder")}
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              value={voiceType}
              onChange={(e) => setVoiceType(e.target.value)}
              className="input"
              placeholder={t("profile.voiceGenrePlaceholder")}
            />
            <input
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="input"
              placeholder={t("profile.countryPlaceholder")}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={openToLabel} onCheckedChange={(v) => setOpenToLabel(v === true)} />
            {t("profile.openToLabelCheckbox")}
          </label>

          <div className="flex items-center justify-between rounded-2xl border border-border bg-card p-3 shadow-pop">
            <div>
              <p className="text-sm font-semibold">{t("profile.artist.accountToggle")}</p>
              <p className="text-xs text-muted-foreground">
                {t("profile.artist.accountToggleHint")}
              </p>
            </div>
            <Switch checked={isArtistAccount} onCheckedChange={setIsArtistAccount} />
          </div>

          {isArtistAccount && (
            <div className="space-y-2 rounded-2xl border border-border bg-card p-3 shadow-pop">
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={artistLinks.genre}
                  onChange={setArtistLink("genre")}
                  className="input"
                  placeholder={t("profile.artist.genrePlaceholder")}
                />
                <input
                  value={artistLinks.label}
                  onChange={setArtistLink("label")}
                  className="input"
                  placeholder={t("profile.artist.labelPlaceholder")}
                />
              </div>
              <input
                value={artistLinks.spotifyUrl}
                onChange={setArtistLink("spotifyUrl")}
                className="input"
                placeholder={t("profile.artist.spotifyPlaceholder")}
              />
              <input
                value={artistLinks.youtubeUrl}
                onChange={setArtistLink("youtubeUrl")}
                className="input"
                placeholder={t("profile.artist.youtubePlaceholder")}
              />
              <input
                value={artistLinks.appleMusicUrl}
                onChange={setArtistLink("appleMusicUrl")}
                className="input"
                placeholder={t("profile.artist.appleMusicPlaceholder")}
              />
              <input
                value={artistLinks.soundcloudUrl}
                onChange={setArtistLink("soundcloudUrl")}
                className="input"
                placeholder={t("profile.artist.soundcloudPlaceholder")}
              />
              <input
                value={artistLinks.instagramUrl}
                onChange={setArtistLink("instagramUrl")}
                className="input"
                placeholder={t("profile.artist.instagramPlaceholder")}
              />
              <input
                value={artistLinks.tiktokUrl}
                onChange={setArtistLink("tiktokUrl")}
                className="input"
                placeholder={t("profile.artist.tiktokPlaceholder")}
              />
              <input
                value={artistLinks.websiteUrl}
                onChange={setArtistLink("websiteUrl")}
                className="input"
                placeholder={t("profile.artist.websitePlaceholder")}
              />
              <input
                value={artistLinks.wikipediaUrl}
                onChange={setArtistLink("wikipediaUrl")}
                className="input"
                placeholder={t("profile.artist.wikipediaPlaceholder")}
              />
              <input
                value={artistLinks.ticketsUrl}
                onChange={setArtistLink("ticketsUrl")}
                className="input"
                placeholder={t("profile.artist.ticketsPlaceholder")}
              />
            </div>
          )}

          <button
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending}
            className="w-full rounded-full bg-brand-coral py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale disabled:opacity-60"
          >
            {t("common.save")}
          </button>
          <button
            onClick={() => logoutMutation.mutate()}
            className="flex w-full items-center justify-center gap-2 rounded-full border border-border bg-card py-2.5 text-sm font-semibold text-foreground shadow-pop press-scale"
          >
            <X className="h-4 w-4" /> {t("auth.logout")}
          </button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
