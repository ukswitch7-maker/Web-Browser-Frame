import React, { useState, useEffect, useRef, useCallback } from "react";
import { 
  ChevronLeft, 
  ChevronRight, 
  RotateCw, 
  Home, 
  Bookmark as BookmarkIcon, 
  History as HistoryIcon,
  Lock,
  Globe,
  Star,
  ExternalLink,
  Code2,
  Plus,
  Trash2,
  ToggleLeft,
  ToggleRight,
  CheckCircle2,
  Info,
  X,
} from "lucide-react";
import { 
  useProxyFetch, 
  useGetBookmarks, 
  useCreateBookmark, 
  useDeleteBookmark, 
  useGetBrowsingHistory, 
  useAddHistoryEntry,
  getGetBookmarksQueryKey,
  getGetBrowsingHistoryQueryKey,
  ProxyResponse
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { normalizeUrl } from "@/lib/url-utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { format } from "date-fns";

// ─── Types ───────────────────────────────────────────────────────────────────

interface Macro {
  id: number;
  title: string;
  urlPattern: string;
  script: string;
  enabled: boolean;
  createdAt: string;
}

interface Toast {
  id: string;
  text: string;
  variant: "success" | "info" | "error";
}

// ─── Toast component ─────────────────────────────────────────────────────────

function ToastList({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col gap-2 pointer-events-none">
      {toasts.map(t => (
        <div
          key={t.id}
          className={`flex items-center gap-3 px-4 py-3 rounded-xl shadow-lg border text-sm font-medium pointer-events-auto animate-in slide-in-from-right-4 duration-300 max-w-xs
            ${t.variant === "success" ? "bg-emerald-950 border-emerald-700 text-emerald-100" :
              t.variant === "error" ? "bg-red-950 border-red-700 text-red-100" :
              "bg-slate-900 border-slate-700 text-slate-100"}`}
        >
          {t.variant === "success" ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" /> : <Info className="w-4 h-4 text-sky-400 shrink-0" />}
          <span className="flex-1">{t.text}</span>
          <button onClick={() => onDismiss(t.id)} className="opacity-50 hover:opacity-100 transition-opacity">
            <X className="w-3 h-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

// ─── New macro form ──────────────────────────────────────────────────────────

function NewMacroForm({ onSave, onCancel }: { onSave: (m: Omit<Macro, "id" | "createdAt">) => void; onCancel: () => void }) {
  const [title, setTitle] = useState("");
  const [urlPattern, setUrlPattern] = useState("");
  const [script, setScript] = useState("// Click a button and notify WebBox\nvar btn = document.querySelector('.play-button');\nif (btn) {\n  btn.click();\n  _webboxNotify('Action completed!', 'success');\n}");

  const handleSave = () => {
    if (!title.trim() || !urlPattern.trim() || !script.trim()) return;
    onSave({ title: title.trim(), urlPattern: urlPattern.trim(), script: script.trim(), enabled: true });
  };

  return (
    <div className="p-3 space-y-2">
      <p className="text-xs text-muted-foreground">Scripts run automatically on matching pages. Use <code className="bg-secondary px-1 rounded text-xs">_webboxNotify(text)</code> to show a toast.</p>
      <Input placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} className="h-8 text-xs" />
      <Input placeholder="URL pattern (e.g. example.com)" value={urlPattern} onChange={e => setUrlPattern(e.target.value)} className="h-8 text-xs font-mono" />
      <textarea
        value={script}
        onChange={e => setScript(e.target.value)}
        rows={6}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs font-mono resize-y focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        placeholder="// Your script here"
      />
      <div className="flex gap-2 justify-end">
        <Button variant="ghost" size="sm" onClick={onCancel} className="h-7 text-xs">Cancel</Button>
        <Button size="sm" onClick={handleSave} className="h-7 text-xs">Save</Button>
      </div>
    </div>
  );
}

// ─── Main component ──────────────────────────────────────────────────────────

export default function BrowserHome() {
  const queryClient = useQueryClient();
  
  const [inputUrl, setInputUrl] = useState("https://www.google.com");
  const [activeUrl, setActiveUrl] = useState("https://www.google.com");
  const [historyStack, setHistoryStack] = useState<string[]>(["https://www.google.com"]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [proxyData, setProxyData] = useState<ProxyResponse | null>(null);
  const [isNavigating, setIsNavigating] = useState(false);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const [macros, setMacros] = useState<Macro[]>([]);
  const [showNewMacro, setShowNewMacro] = useState(false);
  const [macrosPanelOpen, setMacrosPanelOpen] = useState(false);

  const fetchProxy = useProxyFetch();
  const addHistory = useAddHistoryEntry();
  const createBookmark = useCreateBookmark();
  const deleteBookmark = useDeleteBookmark();
  
  const { data: bookmarks } = useGetBookmarks();
  const { data: browsingHistory } = useGetBrowsingHistory();

  const iframeRef = useRef<HTMLIFrameElement>(null);

  // ─── Toast helpers ──────────────────────────────────────────────────────

  const addToast = useCallback((text: string, variant: Toast["variant"] = "success") => {
    const id = Math.random().toString(36).slice(2);
    setToasts(prev => [...prev, { id, text, variant }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 4000);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  // ─── postMessage listener (macros send notifications via postMessage) ───

  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === "WEBBOX_TOAST") {
        const text = typeof e.data.text === "string" ? e.data.text : "Action completed";
        const variant = (["success", "info", "error"].includes(e.data.variant)) ? e.data.variant : "success";
        addToast(text, variant);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [addToast]);

  // ─── Load macros ────────────────────────────────────────────────────────

  const fetchMacros = useCallback(async () => {
    try {
      const r = await fetch("/api/proxy/macros");
      if (r.ok) setMacros(await r.json());
    } catch {}
  }, []);

  useEffect(() => { fetchMacros(); }, [fetchMacros]);

  // ─── Navigation ─────────────────────────────────────────────────────────

  const navigateTo = (url: string, addToStack = true) => {
    const normalized = normalizeUrl(url);
    setInputUrl(normalized);
    setActiveUrl(normalized);
    setIsNavigating(true);

    if (addToStack) {
      const newStack = historyStack.slice(0, historyIndex + 1);
      newStack.push(normalized);
      setHistoryStack(newStack);
      setHistoryIndex(newStack.length - 1);
    }

    fetchProxy.mutate(
      { data: { url: normalized } },
      {
        onSuccess: (data) => {
          setProxyData(data);
          setIsNavigating(false);
          
          addHistory.mutate(
            { data: { url: normalized, title: data.title || normalized, favicon: data.favicon } },
            {
              onSuccess: () => {
                queryClient.invalidateQueries({ queryKey: getGetBrowsingHistoryQueryKey() });
              }
            }
          );
        },
        onError: () => {
          setIsNavigating(false);
          setProxyData({
            proxyUrl: "",
            originalUrl: normalized,
            canEmbed: false,
            title: "Error",
            favicon: null
          });
        }
      }
    );
  };

  // Initial load
  useEffect(() => {
    navigateTo("https://www.google.com", false);
  }, []);

  // ─── iframe onLoad — try macro for cross-origin pages ──────────────────

  const handleIframeLoad = useCallback(() => {
    setIsNavigating(false);

    // Try to execute macro via direct DOM access (only works for same-origin proxied pages).
    // For cross-origin pages (e.g. after Cloudflare redirect), the injected macro script
    // already runs inside the page and sends postMessage — nothing to do here.
    // We just reset the navigating state and let the postMessage handle the toast.
  }, []);

  const handleBack = () => {
    if (historyIndex > 0) {
      const newIndex = historyIndex - 1;
      setHistoryIndex(newIndex);
      navigateTo(historyStack[newIndex], false);
    }
  };

  const handleForward = () => {
    if (historyIndex < historyStack.length - 1) {
      const newIndex = historyIndex + 1;
      setHistoryIndex(newIndex);
      navigateTo(historyStack[newIndex], false);
    }
  };

  const handleRefresh = () => {
    navigateTo(activeUrl, false);
  };

  const handleHome = () => {
    navigateTo("https://www.google.com");
  };

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    navigateTo(inputUrl);
  };

  const isBookmarked = bookmarks?.some(b => b.url === activeUrl);

  const toggleBookmark = () => {
    if (isBookmarked) {
      const bookmark = bookmarks?.find(b => b.url === activeUrl);
      if (bookmark) {
        deleteBookmark.mutate(
          { id: bookmark.id },
          {
            onSuccess: () => {
              queryClient.invalidateQueries({ queryKey: getGetBookmarksQueryKey() });
            }
          }
        );
      }
    } else {
      createBookmark.mutate(
        { data: { url: activeUrl, title: proxyData?.title || activeUrl, favicon: proxyData?.favicon } },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getGetBookmarksQueryKey() });
          }
        }
      );
    }
  };

  // ─── Macro management ───────────────────────────────────────────────────

  const handleSaveMacro = async (m: Omit<Macro, "id" | "createdAt">) => {
    try {
      const r = await fetch("/api/proxy/macros", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(m),
      });
      if (r.ok) {
        await fetchMacros();
        setShowNewMacro(false);
        addToast("Macro saved!", "success");
      }
    } catch {}
  };

  const handleDeleteMacro = async (id: number) => {
    try {
      await fetch(`/api/proxy/macros/${id}`, { method: "DELETE" });
      await fetchMacros();
    } catch {}
  };

  const handleToggleMacro = async (macro: Macro) => {
    try {
      const r = await fetch(`/api/proxy/macros/${macro.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !macro.enabled }),
      });
      if (r.ok) await fetchMacros();
    } catch {}
  };

  // ─── Render ─────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center p-4 md:p-8">
      <ToastList toasts={toasts} onDismiss={dismissToast} />

      {/* Branding Header */}
      <div className="w-full max-w-6xl mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3 text-primary">
          <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center border border-primary/20">
            <Globe className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight">WebBox</h1>
            <p className="text-xs text-muted-foreground font-mono">EMBEDDED BROWSER PLATFORM</p>
          </div>
        </div>
      </div>

      {/* Browser Window */}
      <div className="w-full max-w-6xl h-[80vh] flex flex-col rounded-xl overflow-hidden border border-border shadow-2xl bg-card">
        
        {/* Browser Toolbar */}
        <div className="h-14 bg-secondary flex items-center px-4 gap-2 border-b border-border shrink-0">
          <div className="flex items-center gap-1 mr-2">
            <Button 
              variant="ghost" 
              size="icon" 
              onClick={handleBack} 
              disabled={historyIndex === 0 || isNavigating}
              className="h-8 w-8 text-muted-foreground hover:text-foreground"
            >
              <ChevronLeft className="w-4 h-4" />
            </Button>
            <Button 
              variant="ghost" 
              size="icon" 
              onClick={handleForward} 
              disabled={historyIndex === historyStack.length - 1 || isNavigating}
              className="h-8 w-8 text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className="w-4 h-4" />
            </Button>
            <Button 
              variant="ghost" 
              size="icon" 
              onClick={handleRefresh}
              disabled={isNavigating}
              className="h-8 w-8 text-muted-foreground hover:text-foreground"
            >
              <RotateCw className={`w-4 h-4 ${isNavigating ? 'animate-spin' : ''}`} />
            </Button>
            <Button 
              variant="ghost" 
              size="icon" 
              onClick={handleHome}
              disabled={isNavigating}
              className="h-8 w-8 text-muted-foreground hover:text-foreground"
            >
              <Home className="w-4 h-4" />
            </Button>
          </div>

          {/* Address Bar */}
          <form onSubmit={handleUrlSubmit} className="flex-1 relative flex items-center">
            <div className="absolute left-3 text-muted-foreground flex items-center justify-center">
              {isNavigating ? (
                <div className="w-4 h-4 rounded-full border-2 border-primary border-t-transparent animate-spin" />
              ) : (
                <Lock className="w-4 h-4" />
              )}
            </div>
            <Input
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              className="w-full pl-10 pr-10 h-9 bg-background/50 border-border font-mono text-sm focus-visible:ring-1 focus-visible:ring-primary/50"
              placeholder="Enter URL or search..."
            />
            <button 
              type="button"
              onClick={toggleBookmark}
              className={`absolute right-3 focus:outline-none transition-colors ${isBookmarked ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
            >
              <Star className="w-4 h-4" fill={isBookmarked ? "currentColor" : "none"} />
            </button>
          </form>

          {/* Panels */}
          <div className="flex items-center gap-1 ml-2">
            
            {/* Macros Panel */}
            <Popover open={macrosPanelOpen} onOpenChange={setMacrosPanelOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={`h-8 w-8 hover:text-foreground ${macros.some(m => m.enabled) ? 'text-primary' : 'text-muted-foreground'}`}
                  title="Page Macros"
                >
                  <Code2 className="w-4 h-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-96 p-0" align="end">
                <div className="p-3 border-b border-border flex items-center justify-between">
                  <div>
                    <div className="font-medium text-sm">Page Macros</div>
                    <div className="text-xs text-muted-foreground">Auto-run scripts when a URL matches</div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => setShowNewMacro(v => !v)}
                    title="Add macro"
                  >
                    <Plus className="w-4 h-4" />
                  </Button>
                </div>

                {showNewMacro && (
                  <NewMacroForm
                    onSave={handleSaveMacro}
                    onCancel={() => setShowNewMacro(false)}
                  />
                )}

                <ScrollArea className="h-72">
                  {macros.length === 0 ? (
                    <div className="p-4 text-center text-sm text-muted-foreground">No macros yet. Click + to add one.</div>
                  ) : (
                    <div className="p-1">
                      {macros.map(macro => (
                        <div
                          key={macro.id}
                          className={`p-2 rounded flex items-start gap-2 group ${macro.enabled ? '' : 'opacity-50'}`}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium truncate">{macro.title}</div>
                            <div className="text-xs font-mono text-muted-foreground truncate">{macro.urlPattern}</div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => handleToggleMacro(macro)}
                              className="text-muted-foreground hover:text-foreground transition-colors"
                              title={macro.enabled ? "Disable" : "Enable"}
                            >
                              {macro.enabled
                                ? <ToggleRight className="w-5 h-5 text-primary" />
                                : <ToggleLeft className="w-5 h-5" />}
                            </button>
                            <button
                              onClick={() => handleDeleteMacro(macro.id)}
                              className="text-muted-foreground hover:text-destructive transition-colors opacity-0 group-hover:opacity-100"
                              title="Delete"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </ScrollArea>

                <div className="p-2 border-t border-border">
                  <p className="text-xs text-muted-foreground">
                    Macros are injected into proxied pages. Use <code className="bg-secondary px-1 rounded">_webboxNotify(msg)</code> to show notifications.
                  </p>
                </div>
              </PopoverContent>
            </Popover>

            {/* Bookmarks */}
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground">
                  <BookmarkIcon className="w-4 h-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-80 p-0" align="end">
                <div className="p-3 border-b border-border font-medium text-sm">Bookmarks</div>
                <ScrollArea className="h-72">
                  {bookmarks?.length === 0 ? (
                    <div className="p-4 text-center text-sm text-muted-foreground">No bookmarks yet</div>
                  ) : (
                    <div className="p-1">
                      {bookmarks?.map((bookmark) => (
                        <button
                          key={bookmark.id}
                          onClick={() => navigateTo(bookmark.url)}
                          className="w-full text-left p-2 hover:bg-secondary rounded flex items-center gap-3 transition-colors"
                        >
                          {bookmark.favicon ? (
                            <img src={bookmark.favicon} alt="" className="w-4 h-4" />
                          ) : (
                            <Globe className="w-4 h-4 text-muted-foreground" />
                          )}
                          <div className="flex-1 overflow-hidden">
                            <div className="text-sm font-medium truncate">{bookmark.title}</div>
                            <div className="text-xs text-muted-foreground truncate font-mono">{bookmark.url}</div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </ScrollArea>
              </PopoverContent>
            </Popover>

            {/* History */}
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground">
                  <HistoryIcon className="w-4 h-4" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-80 p-0" align="end">
                <div className="p-3 border-b border-border font-medium text-sm">History</div>
                <ScrollArea className="h-72">
                  {browsingHistory?.length === 0 ? (
                    <div className="p-4 text-center text-sm text-muted-foreground">No history yet</div>
                  ) : (
                    <div className="p-1">
                      {browsingHistory?.map((entry) => (
                        <button
                          key={entry.id}
                          onClick={() => navigateTo(entry.url)}
                          className="w-full text-left p-2 hover:bg-secondary rounded flex flex-col transition-colors"
                        >
                          <div className="flex items-center gap-2 w-full">
                            {entry.favicon ? (
                              <img src={entry.favicon} alt="" className="w-4 h-4 shrink-0" />
                            ) : (
                              <Globe className="w-4 h-4 text-muted-foreground shrink-0" />
                            )}
                            <div className="text-sm font-medium truncate flex-1">{entry.title}</div>
                          </div>
                          <div className="flex items-center justify-between mt-1 pl-6">
                            <div className="text-xs text-muted-foreground truncate max-w-[150px] font-mono">{entry.url}</div>
                            <div className="text-xs text-muted-foreground/50">{format(new Date(entry.visitedAt), "HH:mm")}</div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </ScrollArea>
              </PopoverContent>
            </Popover>

          </div>
        </div>

        {/* Viewport */}
        <div className="flex-1 relative bg-white">
          {isNavigating && !proxyData && (
            <div className="absolute inset-0 z-10 bg-background/50 backdrop-blur-sm flex items-center justify-center">
              <div className="flex flex-col items-center gap-4">
                <div className="w-8 h-8 rounded-full border-4 border-primary/30 border-t-primary animate-spin" />
                <div className="text-sm font-mono text-muted-foreground">Loading connection...</div>
              </div>
            </div>
          )}

          {proxyData && !proxyData.canEmbed && !isNavigating ? (
            <div className="absolute inset-0 z-10 bg-background flex flex-col items-center justify-center p-6 text-center">
              <div className="w-16 h-16 rounded-2xl bg-destructive/10 flex items-center justify-center mb-4 border border-destructive/20">
                <Lock className="w-8 h-8 text-destructive" />
              </div>
              <h2 className="text-xl font-bold mb-2">Connection Blocked</h2>
              <p className="text-muted-foreground max-w-md mb-6">
                This site actively blocks embedding (X-Frame-Options). For your security, WebBox respects these policies.
              </p>
              <a 
                href={activeUrl} 
                target="_blank" 
                rel="noreferrer noopener"
                className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md font-medium hover:bg-primary/90 transition-colors"
              >
                Open in new tab <ExternalLink className="w-4 h-4" />
              </a>
            </div>
          ) : (
            <iframe
              ref={iframeRef}
              src={proxyData ? `/api/proxy/content?url=${encodeURIComponent(activeUrl)}` : "about:blank"}
              className={`w-full h-full border-none bg-white transition-opacity duration-300 ${isNavigating ? 'opacity-50' : 'opacity-100'}`}
              title="Browser Viewport"
              onLoad={handleIframeLoad}
            />
          )}
        </div>

      </div>
    </div>
  );
}
