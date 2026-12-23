/**
 * Android's WebView (the app) paints its own gray play-button picture, stretched to the whole
 * element, on every <video> that has no poster, until the first frame arrives. Chrome doesn't, so
 * it only showed in the app: a big smeared "play" on the feed, the stage and the studio while each
 * video loaded. A poster only shows for exactly that same stretch of time, so a transparent one
 * takes the gray picture's place and lets whatever is behind the video show instead.
 */

/** A 1×1 transparent GIF. Use a real cover as the poster where one exists; this where none does. */
export const BLANK_POSTER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/**
 * Inline in <head> (see __root.tsx), so it runs before the body is parsed and covers every video
 * from then on: server-rendered ones as the parser adds them, the ones React and LiveKit mount
 * later, and any whose poster a re-render takes away. Mutation callbacks run before the next paint,
 * so the gray picture is never drawn.
 */
export const BLANK_POSTER_SCRIPT = `(function(){var P=${JSON.stringify(BLANK_POSTER)};function f(v){if(!v.getAttribute("poster"))v.setAttribute("poster",P)}new MutationObserver(function(ms){for(var i=0;i<ms.length;i++){var m=ms[i];if(m.type==="attributes"){if(m.target.tagName==="VIDEO")f(m.target);continue}for(var j=0;j<m.addedNodes.length;j++){var n=m.addedNodes[j];if(n.nodeType!==1)continue;if(n.tagName==="VIDEO")f(n);else{var vs=n.getElementsByTagName("video");for(var k=0;k<vs.length;k++)f(vs[k])}}}}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["poster"]})})();`;
