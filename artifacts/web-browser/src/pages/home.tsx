import React, { useState, useEffect, useRef } from "react";
import { 
  ChevronLeft, 
  ChevronRight, 
  RotateCw, 
  Home, 
  Bookmark as BookmarkIcon, 
  History as HistoryIcon,
  Search,
  Lock,
  Globe,
  Star,
  ExternalLink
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
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";

export default function BrowserHome() {
  const queryClient = useQueryClient();
  
  const [inputUrl, setInputUrl] = useState("https://en.wikipedia.org");
  const [activeUrl, setActiveUrl] = useState("https://en.wikipedia.org");
  const [historyStack, setHistoryStack] = useState<string[]>(["https://en.wikipedia.org"]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [proxyData, setProxyData] = useState<ProxyResponse | null>(null);
  const [isNavigating, setIsNavigating] = useState(false);

  const fetchProxy = useProxyFetch();
  const addHistory = useAddHistoryEntry();
  const createBookmark = useCreateBookmark();
  const deleteBookmark = useDeleteBookmark();
  
  const { data: bookmarks } = useGetBookmarks();
  const { data: browsingHistory } = useGetBrowsingHistory();

  const iframeRef = useRef<HTMLIFrameElement>(null);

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

  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center p-4 md:p-8">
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
              sandbox="allow-same-origin allow-scripts allow-forms allow-popups"
            />
          )}
        </div>

      </div>
    </div>
  );
}
