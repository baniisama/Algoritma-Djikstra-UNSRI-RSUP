
    // =========================================================================
    // 1. LOAD BUILT-IN DATASET FROM JSON
    // =========================================================================
    let PALEMBANG_NODES_REF = null;
    let BUILTIN_GEOJSON = null;
    let LANDMARK_BY_KEY = new Map();

    async function loadPalembangData() {
      const response = await fetch("./palembang_data.json");
      if (!response.ok) throw new Error(`HTTP ${response.status} while loading palembang_data.json`);

      const data = await response.json();
      if (!data || !Array.isArray(data.features) || !data.referenceNodes) {
        throw new Error("palembang_data.json tidak memiliki format graf yang valid.");
      }

      PALEMBANG_NODES_REF = data.referenceNodes;
      BUILTIN_GEOJSON = { type: data.type || "FeatureCollection", features: data.features };
      Object.values(PALEMBANG_NODES_REF).forEach(item => {
        if (!Array.isArray(item.coord) || item.coord.length !== 2) {
          throw new Error("Koordinat referensi simpul pada palembang_data.json tidak valid.");
        }
        LANDMARK_BY_KEY.set(coordKey(normalizeCoord(item.coord)), item.landmark || "");
      });
    }

    // =========================================================================
    // 2. HAVERSINE DISTANCE & GRAPH TOPOLOGY ENGINE
    // =========================================================================
    function haversineMeters(coord1, coord2) {
      const [lon1, lat1] = coord1;
      const [lon2, lat2] = coord2;
      const R = 6371000.0;
      const phi1 = (lat1 * Math.PI) / 180;
      const phi2 = (lat2 * Math.PI) / 180;
      const dPhi = ((lat2 - lat1) * Math.PI) / 180;
      const dLambda = ((lon2 - lon1) * Math.PI) / 180;

      const a =
        Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
        Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
      return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function normalizeCoord(coord) {
      return [
        Number(Number(coord[0]).toFixed(7)),
        Number(Number(coord[1]).toFixed(7))
      ];
    }

    function coordKey(coord) {
      return `${coord[0].toFixed(7)},${coord[1].toFixed(7)}`;
    }

    /**
     * Parses either:
     *  (A) Pre-processed topology GeoJSON (`feature_role: "graph_edge"` / `"graph_node"`)
     *  (B) Raw Overpass Turbo / OSM GeoJSON (`LineString` ways)
     */
    function buildGraphFromGeoJSON(geojson, isBuiltin = false) {
      const features = Array.isArray(geojson?.features) ? geojson.features : [];
      const hasGraphRoles = features.some(
        f => f?.properties?.feature_role === "graph_edge" || f?.properties?.feature_role === "graph_node"
      );

      if (hasGraphRoles) {
        return parsePreprocessedTopologyGeoJSON(features);
      }
      return parseRawOsmGeoJSON(features, isBuiltin);
    }

    function parsePreprocessedTopologyGeoJSON(features) {
      const nodesMap = new Map(); // key -> { key, coord, id, landmark, roads: Set }
      const adj = new Map(); // key -> array of edge objects
      const allEdges = [];

      // First read explicit graph_node features if present
      features.forEach(feat => {
        if (feat?.properties?.feature_role === "graph_node" && feat?.geometry?.type === "Point") {
          const coord = normalizeCoord(feat.geometry.coordinates);
          const key = coordKey(coord);
          const roadsSet = new Set();
          if (feat.properties.connected_roads) {
            String(feat.properties.connected_roads)
              .split(",")
              .map(s => s.trim())
              .filter(Boolean)
              .forEach(r => roadsSet.add(r));
          }
          nodesMap.set(key, {
            key,
            coord,
            id: feat.properties.node_id || null,
            landmark: LANDMARK_BY_KEY.get(key) || "",
            roads: roadsSet
          });
        }
      });

      // Read graph_edge features
      features.forEach(feat => {
        if (feat?.properties?.feature_role === "graph_edge" && feat?.geometry?.type === "LineString") {
          const rawCoords = feat.geometry.coordinates || [];
          if (rawCoords.length < 2) return;
          const coords = rawCoords.map(normalizeCoord);
          const uCoord = coords[0];
          const vCoord = coords[coords.length - 1];
          const uKey = coordKey(uCoord);
          const vKey = coordKey(vCoord);

          const roadName = feat.properties.road_name || "Ruas Tanpa Nama";
          const highway = feat.properties.highway || "unclassified";
          const oneway = feat.properties.oneway || "no";

          let distM = Number(feat.properties.distance_m);
          if (!Number.isFinite(distM) || distM <= 0) {
            distM = 0;
            for (let i = 1; i < coords.length; i++) {
              distM += haversineMeters(coords[i - 1], coords[i]);
            }
          }
          distM = Number(distM.toFixed(2));

          if (!nodesMap.has(uKey)) {
            nodesMap.set(uKey, {
              key: uKey,
              coord: uCoord,
              id: feat.properties.from_node || null,
              landmark: LANDMARK_BY_KEY.get(uKey) || "",
              roads: new Set()
            });
          }
          if (!nodesMap.has(vKey)) {
            nodesMap.set(vKey, {
              key: vKey,
              coord: vCoord,
              id: feat.properties.to_node || null,
              landmark: LANDMARK_BY_KEY.get(vKey) || "",
              roads: new Set()
            });
          }

          nodesMap.get(uKey).roads.add(roadName);
          nodesMap.get(vKey).roads.add(roadName);

          const edgeObj = {
            fromKey: uKey,
            toKey: vKey,
            weight_m: distM,
            road_name: roadName,
            highway,
            oneway,
            coords
          };
          if (!adj.has(uKey)) adj.set(uKey, []);
          adj.get(uKey).push(edgeObj);
          allEdges.push(edgeObj);
        }
      });

      // Ensure deterministic IDs for any node missing an ID
      const sortedNodes = Array.from(nodesMap.values()).sort((a, b) =>
        a.coord[1] !== b.coord[1] ? a.coord[1] - b.coord[1] : a.coord[0] - b.coord[0]
      );
      sortedNodes.forEach((node, idx) => {
        if (!node.id) {
          node.id = `N${String(idx + 1).padStart(4, "0")}`;
        }
        if (!adj.has(node.key)) adj.set(node.key, []);
      });

      return finalizeGraphStructure(nodesMap, adj, allEdges);
    }

    function parseRawOsmGeoJSON(features, isBuiltin = false) {
      const lineFeatures = features.filter(
        f => f?.geometry?.type === "LineString" && Array.isArray(f.geometry.coordinates) && f.geometry.coordinates.length >= 2
      );

      // 1. Count coordinate occurrences to detect intersections
      const coordCounts = new Map();
      lineFeatures.forEach(feat => {
        const coords = feat.geometry.coordinates.map(normalizeCoord);
        coords.forEach(c => {
          const k = coordKey(c);
          coordCounts.set(k, (coordCounts.get(k) || 0) + 1);
        });
      });

      // 2. Build adjacency list & preserve curved geometry
      const nodesMap = new Map();
      const adj = new Map();
      const allEdges = [];

      const ensureNode = coord => {
        const k = coordKey(coord);
        if (!nodesMap.has(k)) {
          nodesMap.set(k, {
            key: k,
            coord,
            id: null,
            landmark: isBuiltin ? (LANDMARK_BY_KEY.get(k) || "") : "",
            roads: new Set()
          });
        }
        if (!adj.has(k)) adj.set(k, []);
        return k;
      };

      lineFeatures.forEach((feat, fIdx) => {
        const props = feat.properties || {};
        const coords = feat.geometry.coordinates.map(normalizeCoord);
        const roadName = props.name || `Tanpa Nama (${props["@id"] || `way_${fIdx + 1}`})`;
        const highway = props.highway || "unclassified";
        const rawOneway = String(props.oneway || "no").toLowerCase();

        let segStart = coords[0];
        let segCoords = [segStart];
        let segDist = 0;

        for (let i = 1; i < coords.length; i++) {
          const prevPt = coords[i - 1];
          const currPt = coords[i];
          segDist += haversineMeters(prevPt, currPt);
          segCoords.push(currPt);

          const isIntersection = (coordCounts.get(coordKey(currPt)) || 0) > 1;
          const isEnd = i === coords.length - 1;

          if (isIntersection || isEnd) {
            const uKey = ensureNode(segStart);
            const vKey = ensureNode(currPt);

            if (uKey !== vKey) {
              nodesMap.get(uKey).roads.add(roadName);
              nodesMap.get(vKey).roads.add(roadName);
              const roundedDist = Number(segDist.toFixed(2));

              if (rawOneway === "-1") {
                // Reverse one-way
                const revEdge = {
                  fromKey: vKey,
                  toKey: uKey,
                  weight_m: roundedDist,
                  road_name: roadName,
                  highway,
                  oneway: "yes",
                  coords: [...segCoords].reverse()
                };
                adj.get(vKey).push(revEdge);
                allEdges.push(revEdge);
              } else if (rawOneway === "yes" || rawOneway === "1" || rawOneway === "true") {
                // Forward one-way
                const fwdEdge = {
                  fromKey: uKey,
                  toKey: vKey,
                  weight_m: roundedDist,
                  road_name: roadName,
                  highway,
                  oneway: "yes",
                  coords: [...segCoords]
                };
                adj.get(uKey).push(fwdEdge);
                allEdges.push(fwdEdge);
              } else {
                // Two-way road
                const fwdEdge = {
                  fromKey: uKey,
                  toKey: vKey,
                  weight_m: roundedDist,
                  road_name: roadName,
                  highway,
                  oneway: "no",
                  coords: [...segCoords]
                };
                const revEdge = {
                  fromKey: vKey,
                  toKey: uKey,
                  weight_m: roundedDist,
                  road_name: roadName,
                  highway,
                  oneway: "no",
                  coords: [...segCoords].reverse()
                };
                adj.get(uKey).push(fwdEdge);
                adj.get(vKey).push(revEdge);
                allEdges.push(fwdEdge, revEdge);
              }
            }

            segStart = currPt;
            segCoords = [currPt];
            segDist = 0;
          }
        }
      });

      // Deterministic IDs sorted by (lat, lon)
      const sortedNodes = Array.from(nodesMap.values()).sort((a, b) =>
        a.coord[1] !== b.coord[1] ? a.coord[1] - b.coord[1] : a.coord[0] - b.coord[0]
      );
      sortedNodes.forEach((node, idx) => {
        node.id = `N${String(idx + 1).padStart(4, "0")}`;
      });

      return finalizeGraphStructure(nodesMap, adj, allEdges);
    }

    function getAlphabeticalNodeLabel(index) {
      let label = "";
      let value = index + 1;
      while (value > 0) {
        const remainder = (value - 1) % 26;
        label = String.fromCharCode(65 + remainder) + label;
        value = Math.floor((value - 1) / 26);
      }
      return label;
    }

    function finalizeGraphStructure(nodesMap, adj, allEdges) {
      const inDeg = new Map();
      const outDeg = new Map();
      const undirectedAdj = new Map();

      nodesMap.forEach((_, k) => {
        inDeg.set(k, 0);
        outDeg.set(k, 0);
        undirectedAdj.set(k, new Set());
      });

      let totalLengthM = 0;
      let onewayEdgeCount = 0;
      let twowayEdgeCount = 0;

      allEdges.forEach(e => {
        outDeg.set(e.fromKey, (outDeg.get(e.fromKey) || 0) + 1);
        inDeg.set(e.toKey, (inDeg.get(e.toKey) || 0) + 1);
        undirectedAdj.get(e.fromKey)?.add(e.toKey);
        undirectedAdj.get(e.toKey)?.add(e.fromKey);
        totalLengthM += e.weight_m;
        if (e.oneway === "yes") onewayEdgeCount++;
        else twowayEdgeCount++;
      });

      // Weakly Connected Components via BFS
      const visited = new Set();
      const components = [];
      nodesMap.forEach((_, k) => {
        if (!visited.has(k)) {
          const comp = new Set();
          const queue = [k];
          visited.add(k);
          let head = 0;
          while (head < queue.length) {
            const curr = queue[head++];
            comp.add(curr);
            undirectedAdj.get(curr)?.forEach(nxt => {
              if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
              }
            });
          }
          components.push(comp);
        }
      });

      components.sort((a, b) => b.size - a.size);
      const largestComponent = components[0] || new Set();

      // Attach degrees & sorted road list to each node
      const nodesById = new Map();
      nodesMap.forEach((node, k) => {
        node.inDegree = inDeg.get(k) || 0;
        node.outDegree = outDeg.get(k) || 0;
        node.totalDegree = node.inDegree + node.outDegree;
        node.roadsList = Array.from(node.roads).sort();
        nodesById.set(node.id, node);
      });

      const sortedNodesList = Array.from(nodesMap.values()).sort((a, b) => a.id.localeCompare(b.id));
      const endpointGraph = { nodesMap };
      const findEndpointNode = coord => {
        const key = findNearestNodeKey(endpointGraph, coord, false);
        const node = key ? nodesMap.get(key) : null;
        return node && haversineMeters(node.coord, coord) <= 50 ? node : null;
      };
      const unsriNode = findEndpointNode(PALEMBANG_NODES_REF.P_UNSRI.coord);
      const rsmhNode = findEndpointNode(PALEMBANG_NODES_REF.P_RSMH.coord);
      const alphabeticNodeOrder = sortedNodesList.filter(node => node !== unsriNode && node !== rsmhNode);
      if (unsriNode) alphabeticNodeOrder.unshift(unsriNode);
      if (rsmhNode && rsmhNode !== unsriNode) alphabeticNodeOrder.push(rsmhNode);

      alphabeticNodeOrder.forEach((node, index) => {
        node.displayId = getAlphabeticalNodeLabel(index);
      });

      return {
        nodesMap,
        nodesById,
        sortedNodesList,
        adj,
        allEdges,
        stats: {
          vertexCount: nodesMap.size,
          edgeCount: allEdges.length,
          onewayEdgeCount,
          twowayEdgeCount,
          totalLengthM,
          avgEdgeLengthM: allEdges.length ? totalLengthM / allEdges.length : 0,
          componentCount: components.length,
          largestComponentSize: largestComponent.size,
          largestComponent
        }
      };
    }

    function removeGraphNodes(graph, nodeKeys) {
      const removedKeys = new Set(nodeKeys);
      const nodesMap = new Map(
        Array.from(graph.nodesMap.entries()).filter(([key]) => !removedKeys.has(key))
      );
      const allEdges = graph.allEdges.filter(edge =>
        nodesMap.has(edge.fromKey) && nodesMap.has(edge.toKey)
      );
      const adj = new Map(Array.from(nodesMap.keys(), key => [key, []]));
      const roadsByNode = new Map(Array.from(nodesMap.keys(), key => [key, new Set()]));

      allEdges.forEach(edge => {
        adj.get(edge.fromKey).push(edge);
        roadsByNode.get(edge.fromKey).add(edge.road_name);
        roadsByNode.get(edge.toKey).add(edge.road_name);
      });
      nodesMap.forEach((node, key) => {
        node.roads = roadsByNode.get(key);
      });

      return finalizeGraphStructure(nodesMap, adj, allEdges);
    }

    function findNearestNodeKey(graph, targetCoord, restrictToLargestComponent = true) {
      const candidates =
        restrictToLargestComponent && graph.stats.largestComponent.size > 0
          ? Array.from(graph.stats.largestComponent)
          : Array.from(graph.nodesMap.keys());

      let bestKey = null;
      let minDist = Infinity;
      candidates.forEach(k => {
        const node = graph.nodesMap.get(k);
        if (!node) return;
        const d = haversineMeters(node.coord, targetCoord);
        if (d < minDist) {
          minDist = d;
          bestKey = k;
        }
      });
      return bestKey;
    }

    // =========================================================================
    // 3. PURE-DISTANCE DIJKSTRA ALGORITHM (MIN-HEAP PRIORITY QUEUE)
    // =========================================================================
    class MinHeap {
      constructor() {
        this.data = [];
      }
      push(item) {
        this.data.push(item);
        this._bubbleUp(this.data.length - 1);
      }
      pop() {
        if (this.data.length === 0) return null;
        const top = this.data[0];
        const bottom = this.data.pop();
        if (this.data.length > 0) {
          this.data[0] = bottom;
          this._sinkDown(0);
        }
        return top;
      }
      get size() {
        return this.data.length;
      }
      _bubbleUp(idx) {
        while (idx > 0) {
          const parentIdx = (idx - 1) >> 1;
          if (this.data[idx][0] < this.data[parentIdx][0]) {
            [this.data[idx], this.data[parentIdx]] = [this.data[parentIdx], this.data[idx]];
            idx = parentIdx;
          } else break;
        }
      }
      _sinkDown(idx) {
        const len = this.data.length;
        while (true) {
          let smallest = idx;
          const left = (idx << 1) + 1;
          const right = left + 1;
          if (left < len && this.data[left][0] < this.data[smallest][0]) smallest = left;
          if (right < len && this.data[right][0] < this.data[smallest][0]) smallest = right;
          if (smallest !== idx) {
            [this.data[idx], this.data[smallest]] = [this.data[smallest], this.data[idx]];
            idx = smallest;
          } else break;
        }
      }
    }

    function buildRouteResultFromEdges(graph, startKey, edges, visitedCount, iterations = []) {
      let cumulativeM = 0;
      const fullCoords = [];
      const segments = edges.map((edge, idx) => {
        cumulativeM += edge.weight_m;
        if (fullCoords.length === 0) {
          fullCoords.push(...edge.coords);
        } else {
          fullCoords.push(...edge.coords.slice(1));
        }
        return {
          step: idx + 1,
          fromNode: graph.nodesMap.get(edge.fromKey),
          toNode: graph.nodesMap.get(edge.toKey),
          roadName: edge.road_name,
          highway: edge.highway,
          oneway: edge.oneway,
          distanceM: edge.weight_m,
          cumulativeM: Number(cumulativeM.toFixed(2)),
          coords: edge.coords
        };
      });

      const startNode = graph.nodesMap.get(startKey);
      if (edges.length === 0 && startNode) fullCoords.push(startNode.coord);

      return {
        found: true,
        totalDistanceM: Number(edges.reduce((total, edge) => total + edge.weight_m, 0).toFixed(2)),
        visitedCount,
        edges,
        segments,
        fullCoords,
        iterations
      };
    }

    function runDijkstraPureDistance(graph, startKey, goalKey, options = {}) {
      if (!startKey || !goalKey || !graph.nodesMap.has(startKey) || !graph.nodesMap.has(goalKey)) {
        return { found: false, totalDistanceM: 0, visitedCount: 0, edges: [], segments: [], fullCoords: [], iterations: [] };
      }

      if (startKey === goalKey) {
        const iterations = options.captureIterations === false
          ? []
          : [{ iteration: 1, currentKey: startKey, currentDistance: 0, relaxations: [] }];
        return buildRouteResultFromEdges(graph, startKey, [], 1, iterations);
      }

      const captureIterations = options.captureIterations !== false;
      const blockedNodeKeys = options.blockedNodeKeys || new Set();
      const blockedEdges = options.blockedEdges || new Set();
      const pq = new MinHeap();
      const minDist = new Map();
      const parentEdge = new Map();
      const visited = new Set();
      const iterations = [];

      minDist.set(startKey, 0);
      pq.push([0, startKey]);

      while (pq.size > 0) {
        const [currDist, uKey] = pq.pop();
        if (visited.has(uKey)) continue;
        visited.add(uKey);

        if (uKey === goalKey) {
          if (captureIterations) {
            iterations.push({
              iteration: iterations.length + 1,
              currentKey: uKey,
              currentDistance: currDist,
              relaxations: []
            });
          }
          break;
        }

        const neighbors = graph.adj.get(uKey) || [];
        const relaxations = [];
        for (let i = 0; i < neighbors.length; i++) {
          const edge = neighbors[i];
          const vKey = edge.toKey;
          const newDist = currDist + edge.weight_m;
          const previousDistance = minDist.get(vKey) ?? Infinity;

          if (blockedEdges.has(edge) || blockedNodeKeys.has(vKey) || visited.has(vKey)) {
            if (captureIterations) {
              const status = blockedEdges.has(edge) || blockedNodeKeys.has(vKey) ? "blocked" : "visited";
              relaxations.push({ toKey: vKey, roadName: edge.road_name, edgeWeightM: edge.weight_m, candidateDistance: newDist, previousDistance, status });
            }
            continue;
          }

          if (newDist < previousDistance) {
            minDist.set(vKey, newDist);
            parentEdge.set(vKey, edge);
            pq.push([newDist, vKey]);
            if (captureIterations) {
              relaxations.push({ toKey: vKey, roadName: edge.road_name, edgeWeightM: edge.weight_m, candidateDistance: newDist, previousDistance, status: "updated" });
            }
          } else if (captureIterations) {
            relaxations.push({ toKey: vKey, roadName: edge.road_name, edgeWeightM: edge.weight_m, candidateDistance: newDist, previousDistance, status: "unchanged" });
          }
        }

        if (captureIterations) {
          iterations.push({
            iteration: iterations.length + 1,
            currentKey: uKey,
            currentDistance: currDist,
            relaxations
          });
        }
      }

      if (!minDist.has(goalKey)) {
        return {
          found: false,
          totalDistanceM: Infinity,
          visitedCount: visited.size,
          edges: [],
          segments: [],
          fullCoords: [],
          iterations
        };
      }

      // Reconstruct path from goalKey back to startKey
      const rawEdges = [];
      let curr = goalKey;
      while (curr !== startKey) {
        const edge = parentEdge.get(curr);
        if (!edge) break;
        rawEdges.push(edge);
        curr = edge.fromKey;
      }
      rawEdges.reverse();

      return buildRouteResultFromEdges(graph, startKey, rawEdges, visited.size, iterations);
    }

    function routeNodeSequenceKey(startKey, edges) {
      return [startKey, ...edges.map(edge => edge.toKey)].join(">");
    }

    function findKShortestSimpleRoutes(graph, startKey, goalKey, maxRoutes = 3) {
      const shortestRoute = runDijkstraPureDistance(graph, startKey, goalKey);
      if (!shortestRoute.found) return [];

      const routes = [shortestRoute];
      const candidates = [];
      const knownRouteKeys = new Set([routeNodeSequenceKey(startKey, shortestRoute.edges)]);
      let exploredNodeCount = shortestRoute.visitedCount;

      for (let routeIndex = 1; routeIndex < maxRoutes; routeIndex++) {
        const previousRoute = routes[routeIndex - 1];

        for (let spurIndex = 0; spurIndex < previousRoute.edges.length; spurIndex++) {
          const rootEdges = previousRoute.edges.slice(0, spurIndex);
          const rootNodeKeys = [startKey, ...rootEdges.map(edge => edge.toKey)];
          const spurNodeKey = rootNodeKeys[rootNodeKeys.length - 1];
          const blockedEdges = new Set();

          routes.forEach(route => {
            const sharesRoot = route.edges.length > spurIndex &&
              rootEdges.every((edge, index) => route.edges[index] === edge);
            if (sharesRoot) blockedEdges.add(route.edges[spurIndex]);
          });

          const spurRoute = runDijkstraPureDistance(graph, spurNodeKey, goalKey, {
            captureIterations: false,
            blockedNodeKeys: new Set(rootNodeKeys.slice(0, -1)),
            blockedEdges
          });
          exploredNodeCount += spurRoute.visitedCount;
          if (!spurRoute.found) continue;

          const candidateEdges = [...rootEdges, ...spurRoute.edges];
          const candidateKey = routeNodeSequenceKey(startKey, candidateEdges);
          if (knownRouteKeys.has(candidateKey)) continue;

          knownRouteKeys.add(candidateKey);
          candidates.push(buildRouteResultFromEdges(graph, startKey, candidateEdges, exploredNodeCount));
        }

        if (candidates.length === 0) break;
        candidates.sort((a, b) =>
          a.totalDistanceM - b.totalDistanceM ||
          routeNodeSequenceKey(startKey, a.edges).localeCompare(routeNodeSequenceKey(startKey, b.edges))
        );
        routes.push(candidates.shift());
      }

      return routes;
    }

    // =========================================================================
    // 4. APPLICATION STATE & PURE SVG GRAPH ENGINE (NO LEAFLET / NO OSM)
    // =========================================================================
    const SVG_NS = "http://www.w3.org/2000/svg";
    const LOGICAL_WIDTH = 1280;
    const LOGICAL_HEIGHT = 860;
    const LOGICAL_PAD = 95;

    const state = {
      graph: null,
      startKey: null,
      goalKey: null,
      routeOptions: [],
      selectedRouteIndex: 0,
      routeResult: null,
      isBuiltin: true,
      layoutMode: "coordinate",
      showNodeIds: true,
      highlightedStep: null,
      selectedInspectorKey: null,
      // Viewport transform (pan & zoom)
      view: {
        panX: 0,
        panY: 0,
        scale: 1
      },
      // Projection metadata for current graph
      projection: {
        minLon: 0,
        maxLon: 1,
        minLat: 0,
        maxLat: 1,
        cosLat: 1,
        drawScale: 1,
        offsetX: 0,
        offsetY: 0
      },
      // Rendered edge lookup for segment highlighting
      renderedVisualEdges: []
    };

    const svgEl = document.getElementById("graphSvg");
    const viewportGroup = document.getElementById("viewportGroup");
    const edgeLayer = document.getElementById("edgeLayer");
    const routeLayer = document.getElementById("routeLayer");
    const highlightLayer = document.getElementById("highlightLayer");
    const weightBadgeLayer = document.getElementById("weightBadgeLayer");
    const nodeLayer = document.getElementById("nodeLayer");
    const nodeLabelLayer = document.getElementById("nodeLabelLayer");

    function createSvgElement(tag, attrs = {}) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
      return el;
    }

    // Helper: Format numbers in Indonesian locale
    function fmtNum(val, decimals = 0) {
      return Number(val).toLocaleString("id-ID", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      });
    }

    function fmtKm(meters, decimals = 2) {
      return `${fmtNum(meters / 1000, decimals)} km`;
    }

    function fmtWeightPill(meters) {
      return fmtKm(meters);
    }

    // Helper: Toast Notification (Emerald / Cyan / Amber — Zero Red)
    let toastTimer = null;
    function showToast(message, tone = "emerald") {
      const toast = document.getElementById("toastNotification");
      const dot = document.getElementById("toastDot");
      const msg = document.getElementById("toastMessage");

      toast.classList.remove("border-emerald-500/40", "border-sky-500/40", "border-amber-500/40");
      dot.classList.remove("bg-emerald-400", "bg-sky-400", "bg-amber-400");

      if (tone === "amber") {
        toast.classList.add("border-amber-500/40");
        dot.classList.add("bg-amber-400");
      } else if (tone === "sky") {
        toast.classList.add("border-sky-500/40");
        dot.classList.add("bg-sky-400");
      } else {
        toast.classList.add("border-emerald-500/40");
        dot.classList.add("bg-emerald-400");
      }

      msg.textContent = message;
      toast.classList.remove("opacity-0", "translate-y-2");
      toast.classList.add("opacity-100", "translate-y-0");

      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toast.classList.remove("opacity-100", "translate-y-0");
        toast.classList.add("opacity-0", "translate-y-2");
      }, 3600);
    }

    // =========================================================================
    // 5. GRAPH LAYOUT ENGINES (COORDINATE TOPOLOGY & FORCE-DIRECTED SCHEMATIC)
    // =========================================================================
    function projectGeoPoint(lon, lat) {
      const p = state.projection;
      const x = p.offsetX + (lon - p.minLon) * p.cosLat * p.drawScale;
      // Invert Y because latitude increases Northward while SVG Y increases Downward
      const y = p.offsetY + (p.maxLat - lat) * p.drawScale;
      return { x, y };
    }

    function computeCoordinateLayout(graph) {
      const nodes = graph.sortedNodesList;
      if (nodes.length === 0) return;

      let minLon = Infinity, maxLon = -Infinity;
      let minLat = Infinity, maxLat = -Infinity;

      nodes.forEach(n => {
        const [lon, lat] = n.coord;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      });

      // Also include intermediate road curve waypoints so curves fit cleanly
      graph.allEdges.forEach(e => {
        e.coords.forEach(([lon, lat]) => {
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        });
      });

      const meanLat = (minLat + maxLat) / 2;
      const cosLat = Math.cos((meanLat * Math.PI) / 180) || 1;
      const spanX = Math.max(1e-6, (maxLon - minLon) * cosLat);
      const spanY = Math.max(1e-6, maxLat - minLat);

      const availW = LOGICAL_WIDTH - LOGICAL_PAD * 2;
      const availH = LOGICAL_HEIGHT - LOGICAL_PAD * 2;
      const drawScale = Math.min(availW / spanX, availH / spanY);

      const usedW = spanX * drawScale;
      const usedH = spanY * drawScale;
      const offsetX = (LOGICAL_WIDTH - usedW) / 2;
      const offsetY = (LOGICAL_HEIGHT - usedH) / 2;

      state.projection = { minLon, maxLon, minLat, maxLat, cosLat, drawScale, offsetX, offsetY };

      nodes.forEach(node => {
        const pt = projectGeoPoint(node.coord[0], node.coord[1]);
        node.x = pt.x;
        node.y = pt.y;
        node.coordX = pt.x;
        node.coordY = pt.y;
      });
    }

    function computeForceDirectedLayout(graph) {
      const nodes = graph.sortedNodesList;
      const nCount = nodes.length;
      if (nCount === 0) return;

      // Ensure coordinate positions exist as deterministic initial seed
      if (typeof nodes[0].coordX !== "number") {
        computeCoordinateLayout(graph);
      }

      const cx = LOGICAL_WIDTH / 2;
      const cy = LOGICAL_HEIGHT / 2;

      // Initialize positions from normalized geographic layout so topology unfolds cleanly
      const pos = nodes.map(n => ({
        key: n.key,
        x: n.coordX,
        y: n.coordY,
        vx: 0,
        vy: 0
      }));
      const indexByKey = new Map(pos.map((p, i) => [p.key, i]));

      // Build unique undirected links for spring forces
      const linkSet = new Set();
      const links = [];
      graph.allEdges.forEach(e => {
        const pairKey = [e.fromKey, e.toKey].sort().join("|");
        if (!linkSet.has(pairKey) && e.fromKey !== e.toKey) {
          linkSet.add(pairKey);
          links.push({
            u: indexByKey.get(e.fromKey),
            v: indexByKey.get(e.toKey)
          });
        }
      });

      const area = (LOGICAL_WIDTH - 220) * (LOGICAL_HEIGHT - 180);
      const k = Math.sqrt(area / Math.max(1, nCount)) * 1.15;
      const iterations = 280;

      for (let iter = 0; iter < iterations; iter++) {
        const temp = 42 * Math.pow(1 - iter / iterations, 1.35) + 1.2;

        // 1. Repulsive forces between all node pairs
        for (let i = 0; i < nCount; i++) {
          for (let j = i + 1; j < nCount; j++) {
            let dx = pos[i].x - pos[j].x;
            let dy = pos[i].y - pos[j].y;
            let dist = Math.hypot(dx, dy);
            if (dist < 1) {
              dx = (i % 2 === 0 ? 1 : -1) * 1.5;
              dy = (j % 2 === 0 ? 1 : -1) * 1.5;
              dist = Math.hypot(dx, dy);
            }
            const repForce = (k * k * 2.4) / dist;
            const fx = (dx / dist) * repForce;
            const fy = (dy / dist) * repForce;
            pos[i].vx += fx;
            pos[i].vy += fy;
            pos[j].vx -= fx;
            pos[j].vy -= fy;
          }
        }

        // 2. Attractive spring forces along graph edges
        for (let l = 0; l < links.length; l++) {
          const { u, v } = links[l];
          const dx = pos[v].x - pos[u].x;
          const dy = pos[v].y - pos[u].y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const attForce = (dist * dist) / (k * 2.2);
          const fx = (dx / dist) * attForce;
          const fy = (dy / dist) * attForce;
          pos[u].vx += fx;
          pos[u].vy += fy;
          pos[v].vx -= fx;
          pos[v].vy -= fy;
        }

        // 3. Gentle center gravity & soft geographic orientation bias
        for (let i = 0; i < nCount; i++) {
          pos[i].vx += (cx - pos[i].x) * 0.02;
          pos[i].vy += (cy - pos[i].y) * 0.02;
          pos[i].vx += (nodes[i].coordX - pos[i].x) * 0.001;
          pos[i].vy += (nodes[i].coordY - pos[i].y) * 0.001;

          const disp = Math.hypot(pos[i].vx, pos[i].vy);
          if (disp > 0) {
            const capped = Math.min(disp, temp);
            pos[i].x += (pos[i].vx / disp) * capped;
            pos[i].y += (pos[i].vy / disp) * capped;
          }
          pos[i].vx = 0;
          pos[i].vy = 0;
        }
      }

      const minNodeSpacing = Math.sqrt(area / nCount) * 2.4;
      for (let pass = 0; pass < 80; pass++) {
        for (let i = 0; i < nCount; i++) {
          for (let j = i + 1; j < nCount; j++) {
            const dx = pos[j].x - pos[i].x;
            const dy = pos[j].y - pos[i].y;
            const dist = Math.max(1, Math.hypot(dx, dy));
            if (dist >= minNodeSpacing) continue;

            const shift = (minNodeSpacing - dist) * 0.22;
            const shiftX = (dx / dist) * shift;
            const shiftY = (dy / dist) * shift;
            pos[i].x -= shiftX;
            pos[i].y -= shiftY;
            pos[j].x += shiftX;
            pos[j].y += shiftY;
          }
        }
      }

      // Normalize bounding box to fit LOGICAL_WIDTH x LOGICAL_HEIGHT cleanly
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      pos.forEach(p => {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      });

      const scaleX = (LOGICAL_WIDTH - LOGICAL_PAD * 2.2) / Math.max(1, maxX - minX);
      const scaleY = (LOGICAL_HEIGHT - LOGICAL_PAD * 2.2) / Math.max(1, maxY - minY);
      const fitScale = Math.min(scaleX, scaleY);
      const offX = (LOGICAL_WIDTH - (maxX - minX) * fitScale) / 2;
      const offY = (LOGICAL_HEIGHT - (maxY - minY) * fitScale) / 2;

      nodes.forEach((node, i) => {
        node.x = offX + (pos[i].x - minX) * fitScale;
        node.y = offY + (pos[i].y - minY) * fitScale;
      });
    }

    function applyCurrentLayout(recomputePositions = true) {
      if (!state.graph) return;
      if (recomputePositions) {
        if (state.layoutMode === "force") {
          computeForceDirectedLayout(state.graph);
        } else {
          computeCoordinateLayout(state.graph);
        }
      }
      renderGraphScene();
    }

    // =========================================================================
    // 6. SVG GRAPH RENDERING (MERGED TWO-WAY EDGES, BEZIER ONE-WAY, PILL BADGES)
    // =========================================================================
    function getNodeVisualRadius(node) {
      const base = Math.min(13.5, Math.max(8, 7.2 + node.totalDegree * 0.9));
      if (node.key === state.startKey || node.key === state.goalKey) return base + 2;
      return base;
    }

    /**
     * Builds visual edge descriptors:
     * - Two-way roads (oneway: "no") with identical weight in both directions are merged into
     *   a SINGLE edge with arrowheads at BOTH ends and ONE centered pill weight badge.
     * - One-way roads (oneway: "yes") or asymmetric two-way roads are rendered as smooth
     *   quadratic Bezier arcs with clear directional arrows and separated pill badges.
     */
    function buildVisualEdges() {
      const graph = state.graph;
      const route = state.routeResult;

      // Map active shortest-path directed edges: "fromKey|toKey|road_name" -> stepNumber
      const routeStepByEdgeSig = new Map();
      if (route && route.found) {
        route.segments.forEach(seg => {
          const sig = `${seg.fromNode.key}|${seg.toNode.key}|${seg.roadName}`;
          routeStepByEdgeSig.set(sig, seg.step);
        });
      }

      const consumedIndices = new Set();
      const visualEdges = [];

      // Group edges by unordered node pair to detect symmetric two-way pairs & parallel edges
      const pairBuckets = new Map();
      graph.allEdges.forEach((edge, idx) => {
        const pairKey = [edge.fromKey, edge.toKey].sort().join("<>");
        if (!pairBuckets.has(pairKey)) pairBuckets.set(pairKey, []);
        pairBuckets.get(pairKey).push({ edge, idx });
      });

      pairBuckets.forEach(bucket => {
        // First pass: merge symmetric two-way pairs (u->v and v->u with same road & weight)
        for (let i = 0; i < bucket.length; i++) {
          if (consumedIndices.has(bucket[i].idx)) continue;
          const e1 = bucket[i].edge;

          if (e1.oneway !== "yes") {
            let matchIdx = -1;
            for (let j = i + 1; j < bucket.length; j++) {
              if (consumedIndices.has(bucket[j].idx)) continue;
              const e2 = bucket[j].edge;
              if (
                e2.oneway !== "yes" &&
                e2.fromKey === e1.toKey &&
                e2.toKey === e1.fromKey &&
                e2.road_name === e1.road_name &&
                Math.abs(e1.weight_m - e2.weight_m) < 0.05
              ) {
                matchIdx = j;
                break;
              }
            }

            if (matchIdx !== -1) {
              consumedIndices.add(bucket[i].idx);
              consumedIndices.add(bucket[matchIdx].idx);
              const e2 = bucket[matchIdx].edge;

              const sigFwd = `${e1.fromKey}|${e1.toKey}|${e1.road_name}`;
              const sigRev = `${e2.fromKey}|${e2.toKey}|${e2.road_name}`;
              const stepFwd = routeStepByEdgeSig.get(sigFwd) || null;
              const stepRev = routeStepByEdgeSig.get(sigRev) || null;
              const activeStep = stepFwd || stepRev;

              // Orient along traveled direction if on shortest path
              const orientedEdge = stepRev ? e2 : e1;

              visualEdges.push({
                kind: "merged_twoway",
                fromKey: orientedEdge.fromKey,
                toKey: orientedEdge.toKey,
                weight_m: orientedEdge.weight_m,
                road_name: orientedEdge.road_name,
                oneway: "no",
                coords: orientedEdge.coords,
                isRoute: Boolean(activeStep),
                routeStep: activeStep
              });
            }
          }
        }

        // Second pass: remaining edges in this bucket (one-way or asymmetric)
        const remaining = bucket.filter(item => !consumedIndices.has(item.idx));
        remaining.forEach((item, rIdx) => {
          consumedIndices.add(item.idx);
          const e = item.edge;
          const sig = `${e.fromKey}|${e.toKey}|${e.road_name}`;
          const step = routeStepByEdgeSig.get(sig) || null;

          // If multiple unidirectional edges exist in the exact same direction, vary curve amplitude
          const sameDirCount = remaining.filter(
            o => o.edge.fromKey === e.fromKey && o.edge.toKey === e.toKey
          ).length;
          const sameDirRank = remaining
            .filter(o => o.edge.fromKey === e.fromKey && o.edge.toKey === e.toKey)
            .findIndex(o => o.idx === item.idx);

          const curveMultiplier = sameDirCount > 1 ? 1 + sameDirRank * 0.65 : 1;

          visualEdges.push({
            kind: "curved_directed",
            fromKey: e.fromKey,
            toKey: e.toKey,
            weight_m: e.weight_m,
            road_name: e.road_name,
            oneway: e.oneway,
            coords: e.coords,
            curveMultiplier,
            isRoute: Boolean(step),
            routeStep: step
          });
        });
      });

      // Compute SVG path strings & badge anchor coordinates
      visualEdges.forEach(ve => {
        const uNode = graph.nodesMap.get(ve.fromKey);
        const vNode = graph.nodesMap.get(ve.toKey);
        const rStart = getNodeVisualRadius(uNode) + 4.5;
        const rEnd = getNodeVisualRadius(vNode) + 4.5;

        const dx = vNode.x - uNode.x;
        const dy = vNode.y - uNode.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const ux = dx / dist;
        const uy = dy / dist;

        if (ve.kind === "merged_twoway") {
          // Check if node positions still match their original projected coordinates
          const nodesUnmoved =
            Math.hypot(uNode.x - uNode.coordX, uNode.y - uNode.coordY) < 0.5 &&
            Math.hypot(vNode.x - vNode.coordX, vNode.y - vNode.coordY) < 0.5;

          if (state.layoutMode === "coordinate" && nodesUnmoved && ve.coords.length > 2) {
            // Project geographic curve points
            const pts = ve.coords.map(([lon, lat]) => projectGeoPoint(lon, lat));
            pts[0] = { x: uNode.x, y: uNode.y };
            pts[pts.length - 1] = { x: vNode.x, y: vNode.y };

            // Shorten start & end segments so double arrowheads sit outside node circles
            const d0 = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
            const trim0 = Math.min(rStart, d0 * 0.45);
            pts[0] = {
              x: pts[0].x + ((pts[1].x - pts[0].x) / d0) * trim0,
              y: pts[0].y + ((pts[1].y - pts[0].y) / d0) * trim0
            };

            const last = pts.length - 1;
            const dLast = Math.max(1, Math.hypot(pts[last].x - pts[last - 1].x, pts[last].y - pts[last - 1].y));
            const trimLast = Math.min(rEnd, dLast * 0.45);
            pts[last] = {
              x: pts[last].x - ((pts[last].x - pts[last - 1].x) / dLast) * trimLast,
              y: pts[last].y - ((pts[last].y - pts[last - 1].y) / dLast) * trimLast
            };

            ve.pathD = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");

            // Geometric midpoint along polyline for weight pill badge
            const midPt = getPolylineMidpoint(pts);
            ve.badgeX = midPt.x;
            ve.badgeY = midPt.y;
          } else {
            // Straight segment between node centers, trimmed to node outer radii
            const trimS = Math.min(rStart, dist * 0.42);
            const trimE = Math.min(rEnd, dist * 0.42);
            const sx = uNode.x + ux * trimS;
            const sy = uNode.y + uy * trimS;
            const ex = vNode.x - ux * trimE;
            const ey = vNode.y - uy * trimE;

            ve.pathD = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;
            ve.badgeX = (sx + ex) / 2;
            ve.badgeY = (sy + ey) / 2;
          }
        } else {
          // Quadratic Bezier Arc for One-Way / Asymmetric Directed Edges
          // Right-hand normal vector: (-uy, ux). Opposite direction automatically flips normal!
          const nx = -uy;
          const ny = ux;
          const baseCurve = Math.min(44, Math.max(22, dist * 0.17)) * (ve.curveMultiplier || 1);

          const midX = (uNode.x + vNode.x) / 2;
          const midY = (uNode.y + vNode.y) / 2;
          const cx = midX + nx * baseCurve;
          const cy = midY + ny * baseCurve;

          // Trim start along tangent (C - U) and end along tangent (V - C)
          const dStart = Math.max(1, Math.hypot(cx - uNode.x, cy - uNode.y));
          const sx = uNode.x + ((cx - uNode.x) / dStart) * Math.min(rStart, dStart * 0.4);
          const sy = uNode.y + ((cy - uNode.y) / dStart) * Math.min(rStart, dStart * 0.4);

          const dEnd = Math.max(1, Math.hypot(vNode.x - cx, vNode.y - cy));
          const ex = vNode.x - ((vNode.x - cx) / dEnd) * Math.min(rEnd, dEnd * 0.45);
          const ey = vNode.y - ((vNode.y - cy) / dEnd) * Math.min(rEnd, dEnd * 0.45);

          ve.pathD = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;

          // Apex of quadratic Bezier at t = 0.5: B(0.5) = 0.25*S + 0.5*C + 0.25*E
          ve.badgeX = 0.25 * sx + 0.5 * cx + 0.25 * ex;
          ve.badgeY = 0.25 * sy + 0.5 * cy + 0.25 * ey;
        }
      });

      state.renderedVisualEdges = visualEdges;
      return visualEdges;
    }

    function getPolylineMidpoint(pts) {
      if (pts.length === 0) return { x: 0, y: 0 };
      if (pts.length === 1) return pts[0];
      let total = 0;
      const lens = [];
      for (let i = 1; i < pts.length; i++) {
        const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        lens.push(d);
        total += d;
      }
      if (total === 0) return pts[0];
      let half = total / 2;
      for (let i = 0; i < lens.length; i++) {
        if (half <= lens[i] || i === lens.length - 1) {
          const t = lens[i] > 0 ? Math.min(1, Math.max(0, half / lens[i])) : 0.5;
          return {
            x: pts[i].x + (pts[i + 1].x - pts[i].x) * t,
            y: pts[i].y + (pts[i + 1].y - pts[i].y) * t
          };
        }
        half -= lens[i];
      }
      return pts[0];
    }

    function renderGraphScene() {
      if (!state.graph) return;

      edgeLayer.innerHTML = "";
      routeLayer.innerHTML = "";
      highlightLayer.innerHTML = "";
      weightBadgeLayer.innerHTML = "";
      nodeLayer.innerHTML = "";
      nodeLabelLayer.innerHTML = "";

      const visualEdges = buildVisualEdges();

      // 1. Render Base Edges & Shortest Path Edges
      visualEdges.forEach(ve => {
        const isOneway = ve.oneway === "yes";
        const isMergedTwoway = ve.kind === "merged_twoway";
        const isHighlighted = state.highlightedStep !== null && ve.routeStep === state.highlightedStep;

        if (ve.isRoute) {
          const mainRouteAttrs = {
            d: ve.pathD,
            fill: "none",
            stroke: isHighlighted ? "#8d3526" : "#b64d38",
            "stroke-width": isHighlighted ? 4 : 3.2,
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "marker-end": isHighlighted ? "url(#arrow-highlight)" : "url(#arrow-route)"
          };
          const mainRoutePath = createSvgElement("path", mainRouteAttrs);
          routeLayer.appendChild(mainRoutePath);
        } else {
          const strokeColor = isOneway ? "#65736a" : "#a3a89f";
          const pathAttrs = {
            d: ve.pathD,
            fill: "none",
            stroke: strokeColor,
            "stroke-width": isOneway ? 1.8 : 1.6,
            "stroke-opacity": isOneway ? 0.9 : 0.8,
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "marker-end": isOneway ? "url(#arrow-oneway)" : "url(#arrow-twoway)"
          };
          if (isMergedTwoway) {
            pathAttrs["marker-start"] = "url(#arrow-twoway)";
          }
          const edgePath = createSvgElement("path", pathAttrs);
          edgeLayer.appendChild(edgePath);
        }

        // 2. Permanent Weight Pill Badge (<rect> + <text>) on EVERY Edge
        const weightText = fmtWeightPill(ve.weight_m);
        const pillW = Math.max(44, weightText.length * 6.5 + 14);
        const pillH = 20;

        let rectFill = "#f7f6f0";
        let rectStroke = isOneway ? "#65736a" : "#a3a89f";
        let strokeOpacity = "0.9";
        let strokeWidth = "1";
        let textFill = "#26362f";
        let fontWeight = "500";

        if (isHighlighted) {
          rectFill = "#f3e5df";
          rectStroke = "#8d3526";
          strokeOpacity = "1";
          strokeWidth = "1.5";
          textFill = "#762e23";
          fontWeight = "700";
        } else if (ve.isRoute) {
          rectFill = "#f3e5df";
          rectStroke = "#b64d38";
          strokeOpacity = "1";
          strokeWidth = "1.3";
          textFill = "#8d3526";
          fontWeight = "700";
        }

        const badgeG = createSvgElement("g", {
          transform: `translate(${ve.badgeX.toFixed(1)}, ${ve.badgeY.toFixed(1)})`,
          class: ve.isRoute ? "cursor-pointer" : "pointer-events-none"
        });

        const pillRect = createSvgElement("rect", {
          x: (-pillW / 2).toFixed(1),
          y: (-pillH / 2).toFixed(1),
          width: pillW.toFixed(1),
          height: pillH,
          rx: 10,
          ry: 10,
          fill: rectFill,
          stroke: rectStroke,
          "stroke-opacity": strokeOpacity,
          "stroke-width": strokeWidth
        });

        const pillLabel = createSvgElement("text", {
          x: 0,
          y: 3.5,
          "text-anchor": "middle",
          fill: textFill,
          "font-family": "'JetBrains Mono', monospace",
          "font-size": "10.5",
          "font-weight": fontWeight
        });
        pillLabel.textContent = weightText;

        badgeG.appendChild(pillRect);
        badgeG.appendChild(pillLabel);

        if (ve.isRoute && ve.routeStep) {
          badgeG.addEventListener("click", e => {
            e.stopPropagation();
            highlightRouteSegment(ve.routeStep);
          });
        }

        weightBadgeLayer.appendChild(badgeG);
      });

      // 3. Render Graph Nodes & Node ID Labels
      state.graph.sortedNodesList.forEach((node, nodeIndex) => {
        const isStart = node.key === state.startKey;
        const isGoal = node.key === state.goalKey;
        const isSelected = node.key === state.selectedInspectorKey;
        const radius = getNodeVisualRadius(node);

        const nodeG = createSvgElement("g", {
          transform: `translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`,
          class: "graph-node-group",
          "data-node-key": node.key
        });

        // Selection ring if node inspector is open for this node
        if (isSelected) {
          const selRing = createSvgElement("circle", {
            r: radius + 5,
            fill: "none",
            stroke: "#b64d38",
            "stroke-width": 1.5
          });
          nodeG.appendChild(selRing);
        }

        const fillColor = isStart ? "#26362f" : isGoal ? "#b64d38" : "#f7f6f0";
        const strokeColor = isStart || isGoal ? "#f7f6f0" : "#26362f";
        const strokeW = isStart || isGoal ? 2.4 : 1.8;

        const coreCircle = createSvgElement("circle", {
          r: radius.toFixed(1),
          fill: fillColor,
          stroke: strokeColor,
          "stroke-width": strokeW,
          class: `node-core-circle${isStart ? " node-start" : ""}${isGoal ? " node-goal" : ""}`
        });
        nodeG.appendChild(coreCircle);

        nodeG.addEventListener("click", e => {
          e.stopPropagation();
          openNodeInspector(node);
        });
        nodeLayer.appendChild(nodeG);

        // Alphabetical node label inside the circle
        if (state.showNodeIds) {
          const labelG = createSvgElement("g", {
            transform: `translate(${node.x.toFixed(1)}, ${node.y.toFixed(1)})`,
            class: "pointer-events-none"
          });
          const labelText = createSvgElement("text", {
            x: 0,
            y: 3.5,
            "text-anchor": "middle",
            fill: isStart || isGoal ? "#fffdf8" : "#26362f",
            "font-family": "'JetBrains Mono', monospace",
            "font-size": radius < 10 ? "8.5" : "10",
            "font-weight": "700"
          });
          labelText.textContent = node.displayId || getAlphabeticalNodeLabel(nodeIndex);
          labelG.appendChild(labelText);
          nodeLabelLayer.appendChild(labelG);
        }
      });
    }

    // =========================================================================
    // 7. PAN, ZOOM & NODE INSPECTOR CARD
    // =========================================================================
    function applyViewportTransform() {
      const { panX, panY, scale } = state.view;
      viewportGroup.setAttribute("transform", `translate(${panX.toFixed(2)}, ${panY.toFixed(2)}) scale(${scale.toFixed(4)})`);
      document.getElementById("zoomPercentLabel").textContent = `${Math.round(scale * 100)}%`;
    }

    function fitViewportToPoints(points, paddingPx = 65) {
      if (!points || points.length === 0) return;
      const rect = svgEl.getBoundingClientRect();
      const viewW = Math.max(300, rect.width);
      const viewH = Math.max(250, rect.height);

      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      points.forEach(p => {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      });

      const boxW = Math.max(120, maxX - minX);
      const boxH = Math.max(120, maxY - minY);
      const scaleX = (viewW - paddingPx * 2) / boxW;
      const scaleY = (viewH - paddingPx * 2) / boxH;
      const newScale = Math.max(0.35, Math.min(2.4, Math.min(scaleX, scaleY)));

      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;

      state.view.scale = newScale;
      state.view.panX = viewW / 2 - centerX * newScale;
      state.view.panY = viewH / 2 - centerY * newScale;
      applyViewportTransform();
    }

    function zoomAtCenter(factor) {
      const rect = svgEl.getBoundingClientRect();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      zoomAtScreenPoint(cx, cy, factor);
    }

    function zoomAtScreenPoint(sx, sy, factor) {
      const oldScale = state.view.scale;
      const newScale = Math.max(0.35, Math.min(4.5, oldScale * factor));
      const ratio = newScale / oldScale;

      state.view.panX = sx - (sx - state.view.panX) * ratio;
      state.view.panY = sy - (sy - state.view.panY) * ratio;
      state.view.scale = newScale;
      applyViewportTransform();
    }

    // Active canvas pan state
    let activeInteraction = null;

    // Canvas Background Pan & Wheel Zoom
    svgEl.addEventListener("pointerdown", e => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (e.target instanceof Element && e.target.closest(".graph-node-group")) return;
      svgEl.setPointerCapture(e.pointerId);
      svgEl.classList.remove("cursor-grab");
      svgEl.classList.add("cursor-grabbing");
      activeInteraction = {
        type: "pan",
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: state.view.panX,
        startPanY: state.view.panY
      };
    });

    svgEl.addEventListener("pointermove", e => {
      if (!activeInteraction || activeInteraction.type !== "pan" || activeInteraction.pointerId !== e.pointerId) return;
      state.view.panX = activeInteraction.startPanX + (e.clientX - activeInteraction.startClientX);
      state.view.panY = activeInteraction.startPanY + (e.clientY - activeInteraction.startClientY);
      applyViewportTransform();
    });

    svgEl.addEventListener("pointerup", e => {
      if (!activeInteraction || activeInteraction.type !== "pan" || activeInteraction.pointerId !== e.pointerId) return;
      svgEl.classList.remove("cursor-grabbing");
      svgEl.classList.add("cursor-grab");
      activeInteraction = null;
    });

    svgEl.addEventListener(
      "wheel",
      e => {
        e.preventDefault();
        const rect = svgEl.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.14 : 0.88;
        zoomAtScreenPoint(sx, sy, factor);
      },
      { passive: false }
    );

    function openNodeInspector(node) {
      state.selectedInspectorKey = node.key;
      const card = document.getElementById("nodeInspectorCard");
      document.getElementById("inspectorNodeId").textContent = node.displayId;
      document.getElementById("inspectorNodeCoords").textContent = `${node.coord[0].toFixed(5)}, ${node.coord[1].toFixed(5)}`;
      const lmEl = document.getElementById("inspectorNodeLandmark");
      if (node.landmark) {
        lmEl.textContent = node.landmark;
        lmEl.classList.remove("hidden");
      } else {
        lmEl.textContent = "";
        lmEl.classList.add("hidden");
      }

      document.getElementById("inspectorInDeg").textContent = node.inDegree;
      document.getElementById("inspectorOutDeg").textContent = node.outDegree;

      const roadsBox = document.getElementById("inspectorRoadsList");
      roadsBox.innerHTML = node.roadsList
        .map(r => `<span class="inline-block bg-slate-800 border border-slate-700 text-slate-200 px-1.5 py-0.5 rounded text-[10px]">${escapeHtml(r)}</span>`)
        .join(" ");

      card.classList.remove("hidden");
      renderGraphScene();
    }

    function closeNodeInspector() {
      state.selectedInspectorKey = null;
      document.getElementById("nodeInspectorCard").classList.add("hidden");
      renderGraphScene();
    }

    function highlightRouteSegment(stepNumber) {
      state.highlightedStep = stepNumber;

      // Update active card styling in sidebar
      document.querySelectorAll(".route-step-card").forEach(card => {
        const s = Number(card.dataset.step);
        if (s === stepNumber) {
          card.classList.add("border-amber-400", "bg-amber-500/10");
          card.classList.remove("border-slate-800", "bg-[#0b1120]");
        } else {
          card.classList.remove("border-amber-400", "bg-amber-500/10");
          card.classList.add("border-slate-800", "bg-[#0b1120]");
        }
      });

      renderGraphScene();

      const seg = state.routeResult?.segments?.find(s => s.step === stepNumber);
      if (seg) {
        fitViewportToPoints(
          [
            { x: seg.fromNode.x, y: seg.fromNode.y },
            { x: seg.toNode.x, y: seg.toNode.y }
          ],
          150
        );
      }
    }

    // =========================================================================
    // 6. SIDEBAR UI UPDATERS (HEADER, ROUTE TAB, TOPOLOGY TAB, EXPORT BADGES)
    // =========================================================================
    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function populateNodeSelectors() {
      const startSel = document.getElementById("startNodeSelect");
      const goalSel = document.getElementById("goalNodeSelect");
      startSel.innerHTML = "";
      goalSel.innerHTML = "";

      const endpoints = [
        { name: "UNSRI Bukit Besar", coord: PALEMBANG_NODES_REF.P_UNSRI.coord },
        { name: "RSUP Dr. Mohammad Hoesin (RSMH)", coord: PALEMBANG_NODES_REF.P_RSMH.coord }
      ];
      const matchedEndpoints = [];
      const usedKeys = new Set();

      endpoints.forEach(endpoint => {
        const key = findNearestNodeKey(state.graph, endpoint.coord, false);
        const node = key ? state.graph.nodesMap.get(key) : null;
        if (!node || usedKeys.has(key) || haversineMeters(node.coord, endpoint.coord) > 50) return;
        usedKeys.add(key);
        matchedEndpoints.push({ key, label: `${node.displayId} — ${endpoint.name}` });
      });

      if (matchedEndpoints.length !== endpoints.length) {
        state.startKey = null;
        state.goalKey = null;
        [startSel, goalSel].forEach(select => {
          const option = document.createElement("option");
          option.value = "";
          option.textContent = "Graf harus mencakup UNSRI dan RSMH";
          select.appendChild(option);
          select.disabled = true;
        });
        return;
      }

      const allowedKeys = new Set(matchedEndpoints.map(endpoint => endpoint.key));
      matchedEndpoints.forEach(endpoint => {
        [startSel, goalSel].forEach(select => {
          const option = document.createElement("option");
          option.value = endpoint.key;
          option.textContent = endpoint.label;
          select.appendChild(option);
        });
      });

      startSel.disabled = false;
      goalSel.disabled = false;
      if (!allowedKeys.has(state.startKey)) state.startKey = matchedEndpoints[0].key;
      if (!allowedKeys.has(state.goalKey) || state.goalKey === state.startKey) {
        state.goalKey = matchedEndpoints.find(endpoint => endpoint.key !== state.startKey).key;
      }
      startSel.value = state.startKey;
      goalSel.value = state.goalKey;
    }

    function updateHeaderAndExportBadges() {
      const { vertexCount, edgeCount } = state.graph.stats;
      const metaText = "FATHIR AR RABBANI | 09021382530135";

      document.getElementById("desktopHeaderMeta").textContent = metaText;
      document.getElementById("mobileHeaderMeta").textContent = metaText;
      document.getElementById("exportTopoBadge").textContent = `${fmtNum(vertexCount)} simpul · ${fmtNum(edgeCount)} sisi`;
    }

    function renderRouteChoices() {
      const box = document.getElementById("routeChoicesBox");
      const container = document.getElementById("routeChoicesContainer");
      const count = document.getElementById("routeChoicesCount");
      const note = document.getElementById("routeChoicesNote");
      const routes = state.routeOptions;

      container.innerHTML = "";
      box.classList.toggle("hidden", routes.length === 0);
      count.textContent = `${routes.length} jalur`;

      routes.forEach((route, index) => {
        const button = document.createElement("button");
        const isSelected = index === state.selectedRouteIndex;
        const routeName = index === 0 ? "Rute Terpendek" : `Alternatif ${index}`;
        button.type = "button";
        button.setAttribute("aria-pressed", String(isSelected));
        button.className = `w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg border text-left transition ${
          isSelected
            ? "bg-emerald-500/10 border-emerald-500/50 text-emerald-200"
            : "bg-[#111827] border-slate-800 hover:border-slate-600 text-slate-300"
        }`;
        button.innerHTML = `
          <span class="min-w-0">
            <span class="block text-xs font-semibold">${routeName}</span>
            <span class="block text-[10px] text-slate-400">${fmtNum(route.segments.length)} segmen</span>
          </span>
          <span class="font-mono text-xs font-bold shrink-0">${fmtKm(route.totalDistanceM)}</span>
        `;
        button.addEventListener("click", () => selectRouteOption(index));
        container.appendChild(button);
      });

      note.textContent = routes.length < 3 ? `Hanya ${routes.length} jalur tersedia.` : "";
      note.classList.toggle("hidden", routes.length >= 3);
    }

    function selectRouteOption(index) {
      const route = state.routeOptions[index];
      if (!route || index === state.selectedRouteIndex) return;

      state.selectedRouteIndex = index;
      state.routeResult = route;
      state.highlightedStep = null;
      renderGraphScene();
      updateRouteTabUI();
    }

    function updateRouteTabUI() {
      const route = state.routeResult;
      const unreachableBanner = document.getElementById("routeUnreachableBanner");
      const stepsContainer = document.getElementById("routeStepsContainer");
      const condensedList = document.getElementById("condensedRoadList");
      const condensedCount = document.getElementById("condensedRoadCount");

      renderRouteChoices();
      stepsContainer.innerHTML = "";
      condensedList.innerHTML = "";

      if (!route || !route.found) {
        unreachableBanner.classList.remove("hidden");
        document.getElementById("metricTotalKm").textContent = "—";
        document.getElementById("metricSegmentCount").textContent = "0";
        document.getElementById("metricVisitedCount").textContent = fmtNum(route?.visitedCount || 0);
        document.getElementById("exportRouteBadge").textContent = "0,00 km";
        condensedCount.textContent = "0 ruas";
        return;
      }

      unreachableBanner.classList.add("hidden");

      document.getElementById("metricTotalKm").textContent = fmtKm(route.totalDistanceM);
      document.getElementById("metricSegmentCount").textContent = fmtNum(route.segments.length);
      document.getElementById("metricVisitedCount").textContent = fmtNum(route.visitedCount);
      document.getElementById("exportRouteBadge").textContent = fmtKm(route.totalDistanceM);

      // Condensed sequential roads
      const condensed = [];
      route.segments.forEach(seg => {
        if (condensed.length === 0 || condensed[condensed.length - 1].name !== seg.roadName) {
          condensed.push({ name: seg.roadName, distM: seg.distanceM });
        } else {
          condensed[condensed.length - 1].distM += seg.distanceM;
        }
      });

      condensedCount.textContent = `${condensed.length} koridor`;
      condensed.forEach((item, idx) => {
        const chip = document.createElement("span");
        chip.className = "inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#111827] border border-slate-800 text-[11px] text-slate-200";
        chip.innerHTML = `<span class="font-mono text-emerald-400 font-semibold">${idx + 1}.</span> ${escapeHtml(item.name)} <span class="font-mono text-[10px] text-slate-400">(${fmtKm(item.distM)})</span>`;
        condensedList.appendChild(chip);
      });

      // Step-by-step segment cards
      if (route.segments.length === 0) {
        stepsContainer.innerHTML = `<div class="bg-[#0b1120] border border-slate-800 rounded-xl p-3 text-xs text-slate-400">Simpul awal dan tujuan berada pada titik yang sama (0,00 km).</div>`;
        return;
      }

      route.segments.forEach(seg => {
        const card = document.createElement("div");
        card.dataset.step = seg.step;
        card.className = "route-step-card bg-[#0b1120] hover:bg-slate-800/70 border border-slate-800 rounded-xl p-3 cursor-pointer transition group";

        const dirBadge =
          seg.oneway === "yes"
            ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-sky-500/15 text-sky-300 border border-sky-500/25">1 Arah</span>`
            : `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">2 Arah</span>`;

        card.innerHTML = `
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="w-5 h-5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-mono text-[11px] font-bold flex items-center justify-center shrink-0">${seg.step}</span>
              <span class="font-mono text-xs font-semibold text-slate-200 group-hover:text-amber-300 transition">${seg.fromNode.displayId} → ${seg.toNode.displayId}</span>
              ${dirBadge}
            </div>
            <span class="font-mono text-xs font-bold text-emerald-400 shrink-0">${fmtKm(seg.distanceM)}</span>
          </div>
          <div class="mt-1.5 pl-7 flex items-center justify-between gap-2">
            <span class="text-xs text-slate-300 truncate">${escapeHtml(seg.roadName)}</span>
            <span class="font-mono text-[10px] text-slate-400 shrink-0">Kumulatif: ${fmtKm(seg.cumulativeM)}</span>
          </div>
        `;

        card.addEventListener("click", () => {
          highlightRouteSegment(seg.step);
        });

        stepsContainer.appendChild(card);
      });
    }

    function updateDijkstraIterationUI() {
      const route = state.routeOptions[0] || state.routeResult;
      const iterations = route?.iterations || [];
      const startNode = state.graph.nodesMap.get(state.startKey);
      const goalNode = state.graph.nodesMap.get(state.goalKey);
      const summary = document.getElementById("dijkstraIterationSummary");
      const count = document.getElementById("dijkstraIterationCount");
      const container = document.getElementById("dijkstraIterationsContainer");

      container.innerHTML = "";
      count.textContent = `${fmtNum(iterations.length)} iterasi`;
      summary.textContent = route?.found
        ? `${startNode?.displayId || "?"} → ${goalNode?.displayId || "?"} · rute terpendek ${fmtKm(route.totalDistanceM)} · ${fmtNum(iterations.length)} simpul diproses`
        : `${startNode?.displayId || "?"} → ${goalNode?.displayId || "?"} · rute tidak ditemukan`;

      if (iterations.length === 0) {
        container.innerHTML = `<p class="text-[11px] text-slate-500 text-center py-3">Tidak ada iterasi untuk ditampilkan.</p>`;
        return;
      }

      iterations.forEach(iteration => {
        const currentNode = state.graph.nodesMap.get(iteration.currentKey);
        const details = document.createElement("details");
        details.className = "bg-[#111827] border border-slate-800 rounded-lg p-2.5";
        details.open = iteration.iteration === 1;

        const relaxationRows = iteration.relaxations.map(relaxation => {
          const targetNode = state.graph.nodesMap.get(relaxation.toKey);
          const previousDistance = Number.isFinite(relaxation.previousDistance)
            ? fmtKm(relaxation.previousDistance)
            : "belum dijangkau";
          const outcome = relaxation.status === "updated"
            ? "Jarak diperbarui"
            : relaxation.status === "visited"
              ? "Simpul sudah diproses"
              : relaxation.status === "blocked"
                ? "Sisi dilewati"
                : "Jarak tidak diperbarui";
          const outcomeClass = relaxation.status === "updated" ? "text-emerald-300" : "text-slate-400";

          return `
            <li class="rounded-md bg-[#0b1120] px-2 py-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-slate-200">Ke ${escapeHtml(targetNode?.displayId || "?")} · ${escapeHtml(relaxation.roadName)}</span>
                <span class="${outcomeClass} shrink-0">${outcome}</span>
              </div>
              <div class="font-mono text-[10px] text-slate-400 mt-0.5">
                ${fmtKm(iteration.currentDistance)} + ${fmtKm(relaxation.edgeWeightM)} = ${fmtKm(relaxation.candidateDistance)}
                <span class="ml-1">(sebelumnya: ${previousDistance})</span>
              </div>
            </li>
          `;
        }).join("");

        details.innerHTML = `
          <summary class="flex items-center justify-between gap-2 cursor-pointer list-none">
            <span class="text-xs font-semibold text-slate-200">
              Iterasi ${fmtNum(iteration.iteration)} · pilih ${escapeHtml(currentNode?.displayId || "?")}
              ${currentNode?.landmark ? `<span class="font-normal text-slate-400">— ${escapeHtml(currentNode.landmark)}</span>` : ""}
            </span>
            <span class="font-mono text-[10px] text-indigo-300 shrink-0">${fmtKm(iteration.currentDistance)}</span>
          </summary>
          <ul class="mt-2 space-y-1.5">
            ${relaxationRows || `<li class="text-[10px] text-slate-500">${iteration.currentKey === state.goalKey ? "Tujuan ditemukan; pencarian berhenti." : "Tidak ada sisi keluar yang dapat diperiksa."}</li>`}
          </ul>
        `;
        container.appendChild(details);
      });
    }

    function updateTopologyTabUI() {
      const { stats, sortedNodesList } = state.graph;

      document.getElementById("topoVertices").textContent = fmtNum(stats.vertexCount);
      document.getElementById("topoEdges").textContent = fmtNum(stats.edgeCount);
      document.getElementById("topoEdgeBreakdown").textContent = `${fmtNum(stats.onewayEdgeCount)} satu arah · ${fmtNum(stats.twowayEdgeCount)} dua arah`;
      document.getElementById("topoTotalLength").textContent = `${fmtNum(stats.totalLengthM / 1000, 2)} km`;
      document.getElementById("topoAvgLength").textContent = fmtKm(stats.avgEdgeLengthM);

      document.getElementById("topoWccCount").textContent = fmtNum(stats.componentCount);
      const pct = stats.vertexCount > 0 ? Math.round((stats.largestComponentSize / stats.vertexCount) * 100) : 0;
      document.getElementById("topoWccDetail").textContent =
        stats.componentCount === 1
          ? `1 komponen utama (${fmtNum(stats.largestComponentSize)} simpul · 100% terhubung)`
          : `${fmtNum(stats.componentCount)} komponen (utama: ${fmtNum(stats.largestComponentSize)} simpul / ${pct}%)`;

      // Top 5 Busiest Intersections
      const topHubs = [...sortedNodesList]
        .sort((a, b) => b.totalDegree - a.totalDegree || a.id.localeCompare(b.id))
        .slice(0, 5);

      const hubsList = document.getElementById("topHubsList");
      hubsList.innerHTML = "";
      topHubs.forEach((hub, idx) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "w-full text-left bg-[#111827] hover:bg-slate-800/80 border border-slate-800/90 hover:border-sky-500/40 rounded-lg p-2.5 transition space-y-1";
        item.innerHTML = `
          <div class="flex items-center justify-between">
            <div class="flex items-center gap-2">
              <span class="font-mono text-[11px] font-bold text-sky-400">#${idx + 1} ${hub.displayId}</span>
              ${hub.landmark ? `<span class="text-[11px] text-slate-300 truncate max-w-[165px]">${escapeHtml(hub.landmark)}</span>` : ""}
            </div>
            <span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 border border-slate-700">In:${hub.inDegree} · Out:${hub.outDegree}</span>
          </div>
          <p class="text-[11px] text-slate-400 truncate">${escapeHtml(hub.roadsList.join(", "))}</p>
        `;
        item.addEventListener("click", () => focusNodeInGraph(hub));
        hubsList.appendChild(item);
      });

      // Render initial search results
      renderNodeSearchResults(document.getElementById("nodeSearchInput").value);
      renderAdjacencyList(document.getElementById("adjacencySearchInput").value);
    }

    function renderNodeSearchResults(query) {
      const container = document.getElementById("nodeSearchResults");
      container.innerHTML = "";
      const q = String(query || "").trim().toLowerCase();

      const matches = state.graph.sortedNodesList
        .filter(node => {
          if (!q) return true;
          return (
            node.id.toLowerCase().includes(q) ||
            node.displayId.toLowerCase().includes(q) ||
            node.landmark.toLowerCase().includes(q) ||
            node.roadsList.some(r => r.toLowerCase().includes(q))
          );
        })
        .slice(0, 25);

      if (matches.length === 0) {
        container.innerHTML = `<p class="text-[11px] text-slate-500 py-2 text-center">Tidak ada simpul yang cocok dengan "${escapeHtml(query)}".</p>`;
        return;
      }

      matches.forEach(node => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "w-full text-left flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-[#111827] hover:bg-slate-800/80 border border-slate-800/80 hover:border-slate-700 transition";
        row.innerHTML = `
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-mono text-xs font-semibold text-slate-100">${node.displayId}</span>
              ${node.landmark ? `<span class="text-[11px] text-sky-300 truncate">${escapeHtml(node.landmark)}</span>` : ""}
            </div>
            <p class="text-[11px] text-slate-400 truncate">${escapeHtml(node.roadsList.join(", "))}</p>
          </div>
          <span class="font-mono text-[10px] text-slate-400 shrink-0">deg ${node.totalDegree}</span>
        `;
        row.addEventListener("click", () => focusNodeInGraph(node));
        container.appendChild(row);
      });
    }

    function renderAdjacencyList(query) {
      const container = document.getElementById("adjacencyListContainer");
      const edgeCount = document.getElementById("adjacencyEdgeCount");
      const q = String(query || "").trim().toLowerCase();
      const graph = state.graph;

      edgeCount.textContent = `${fmtNum(graph.stats.edgeCount)} sisi berarah`;
      container.innerHTML = "";

      const matches = [...graph.sortedNodesList]
        .sort((a, b) => a.displayId.localeCompare(b.displayId))
        .filter(node => {
        if (!q) return true;
        const outgoing = graph.adj.get(node.key) || [];
        return (
          node.displayId.toLowerCase().includes(q) ||
          node.landmark.toLowerCase().includes(q) ||
          node.roadsList.some(road => road.toLowerCase().includes(q)) ||
          outgoing.some(edge => {
            const neighbor = graph.nodesMap.get(edge.toKey);
            return neighbor?.displayId.toLowerCase().includes(q);
          })
        );
      });

      if (matches.length === 0) {
        container.innerHTML = `<p class="text-[11px] text-slate-500 py-3 text-center">Tidak ada simpul atau ruas yang cocok dengan "${escapeHtml(query)}".</p>`;
        return;
      }

      matches.forEach((node, index) => {
        const outgoing = [...(graph.adj.get(node.key) || [])].sort((a, b) => {
          const aId = graph.nodesMap.get(a.toKey)?.displayId || "";
          const bId = graph.nodesMap.get(b.toKey)?.displayId || "";
          return aId.localeCompare(bId) || a.road_name.localeCompare(b.road_name);
        });
        const details = document.createElement("details");
        details.className = "bg-[#0b1120] border border-slate-800 rounded-xl p-3";
        details.open = index === 0;

        const neighbors = outgoing.length
          ? outgoing.map(edge => {
            const neighbor = graph.nodesMap.get(edge.toKey);
            return `
              <li class="rounded-lg bg-[#111827] border border-slate-800/80 p-2.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono text-xs font-semibold text-slate-100">${escapeHtml(node.displayId)} → ${escapeHtml(neighbor?.displayId || "?")}</span>
                  <span class="font-mono text-[11px] text-sky-300 shrink-0">${fmtKm(edge.weight_m)}</span>
                </div>
                <p class="text-[11px] text-slate-400 mt-1">${escapeHtml(edge.road_name)} · ${edge.oneway === "yes" ? "satu arah" : "dua arah"}</p>
              </li>
            `;
          }).join("")
          : `<li class="text-[11px] text-slate-500 py-1">Tidak ada sisi keluar.</li>`;

        details.innerHTML = `
          <summary class="flex items-center justify-between gap-2 cursor-pointer list-none">
            <span class="min-w-0">
              <span class="font-mono text-sm font-bold text-sky-300">${escapeHtml(node.displayId)}</span>
              <span class="text-xs text-slate-300 ml-1">${escapeHtml(node.landmark || "Simpul tanpa nama")}</span>
            </span>
            <span class="font-mono text-[10px] text-slate-400 shrink-0">${fmtNum(outgoing.length)} sisi keluar</span>
          </summary>
          <ul class="mt-2 space-y-1.5">${neighbors}</ul>
        `;
        container.appendChild(details);
      });
    }

    function focusNodeInGraph(node) {
      fitViewportToPoints([{ x: node.x, y: node.y }], 220);
      openNodeInspector(node);
    }

    // =========================================================================
    // 9. RECOMPUTE ROUTE & SYNCHRONIZE VIEW
    // =========================================================================
    function recomputeAndRenderRoute(fitBounds = false) {
      state.highlightedStep = null;
      state.routeOptions = findKShortestSimpleRoutes(state.graph, state.startKey, state.goalKey, 3);
      state.selectedRouteIndex = 0;
      state.routeResult = state.routeOptions[0] || runDijkstraPureDistance(state.graph, state.startKey, state.goalKey);
      renderGraphScene();
      updateRouteTabUI();
      updateDijkstraIterationUI();

      if (fitBounds) {
        fitGraphToActiveRoute();
      }
    }

    function fitGraphToActiveRoute() {
      if (state.routeResult && state.routeResult.found && state.routeResult.segments.length > 0) {
        const pts = [];
        state.routeResult.segments.forEach(seg => {
          pts.push({ x: seg.fromNode.x, y: seg.fromNode.y });
          pts.push({ x: seg.toNode.x, y: seg.toNode.y });
        });
        fitViewportToPoints(pts, 85);
      } else {
        fitGraphToWholeGraph();
      }
    }

    function fitGraphToWholeGraph() {
      if (!state.graph || state.graph.sortedNodesList.length === 0) return;
      fitViewportToPoints(
        state.graph.sortedNodesList.map(n => ({ x: n.x, y: n.y })),
        60
      );
    }

    // =========================================================================
    // 10. GEOJSON IMPORT & EXPORT (COMPATIBLE WITH PYTHON SCRIPT & OVERPASS)
    // =========================================================================
    // =========================================================================
    // 8. GEOJSON IMPORT & EXPORT (COMPATIBLE WITH PYTHON SCRIPT & OVERPASS)
    // =========================================================================
    function buildExportTopologyGeoJSON() {
      const features = [];

      // Graph Edges
      state.graph.allEdges.forEach(edge => {
        const uNode = state.graph.nodesMap.get(edge.fromKey);
        const vNode = state.graph.nodesMap.get(edge.toKey);
        features.push({
          type: "Feature",
          properties: {
            feature_role: "graph_edge",
            from_node: uNode.id,
            to_node: vNode.id,
            road_name: edge.road_name,
            highway: edge.highway,
            oneway: edge.oneway,
            distance_m: edge.weight_m
          },
          geometry: {
            type: "LineString",
            coordinates: edge.coords.map(c => [c[0], c[1]])
          }
        });
      });

      // Graph Nodes
      state.graph.sortedNodesList.forEach(node => {
        features.push({
          type: "Feature",
          properties: {
            feature_role: "graph_node",
            node_id: node.id,
            in_degree: node.inDegree,
            out_degree: node.outDegree,
            connected_roads: node.roadsList.join(", ")
          },
          geometry: {
            type: "Point",
            coordinates: [node.coord[0], node.coord[1]]
          }
        });
      });

      return { type: "FeatureCollection", features };
    }

    function buildExportRouteGeoJSON() {
      const startNode = state.graph.nodesMap.get(state.startKey);
      const goalNode = state.graph.nodesMap.get(state.goalKey);
      const route = state.routeResult;
      const features = [];

      if (route && route.found && route.fullCoords.length >= 2) {
        features.push({
          type: "Feature",
          properties: {
            feature_role: "shortest_path_full",
            route_variant: state.selectedRouteIndex === 0 ? "shortest" : "alternative",
            route_rank: state.selectedRouteIndex + 1,
            start_node: startNode.id,
            goal_node: goalNode.id,
            total_distance_m: route.totalDistanceM,
            total_distance_km: Number((route.totalDistanceM / 1000).toFixed(3)),
            total_segments: route.segments.length
          },
          geometry: {
            type: "LineString",
            coordinates: route.fullCoords.map(c => [c[0], c[1]])
          }
        });

        route.segments.forEach(seg => {
          features.push({
            type: "Feature",
            properties: {
              feature_role: "route_segment",
              step: seg.step,
              from_node: seg.fromNode.id,
              to_node: seg.toNode.id,
              road_name: seg.roadName,
              segment_distance_m: seg.distanceM,
              cumulative_distance_m: seg.cumulativeM
            },
            geometry: {
              type: "LineString",
              coordinates: seg.coords.map(c => [c[0], c[1]])
            }
          });
        });
      }

      if (startNode) {
        features.push({
          type: "Feature",
          properties: {
            feature_role: "start_point",
            node_id: startNode.id,
            label: startNode.landmark || `Titik Awal (${startNode.id})`
          },
          geometry: {
            type: "Point",
            coordinates: [startNode.coord[0], startNode.coord[1]]
          }
        });
      }

      if (goalNode) {
        features.push({
          type: "Feature",
          properties: {
            feature_role: "goal_point",
            node_id: goalNode.id,
            label: goalNode.landmark || `Titik Tujuan (${goalNode.id})`
          },
          geometry: {
            type: "Point",
            coordinates: [goalNode.coord[0], goalNode.coord[1]]
          }
        });
      }

      return { type: "FeatureCollection", features };
    }

    function downloadGeoJSONFile(filename, dataObj) {
      const jsonStr = JSON.stringify(dataObj, null, 2);
      const blob = new Blob([jsonStr], { type: "application/geo+json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast(`File "${filename}" berhasil diunduh.`, "emerald");
    }

    async function handleImportedFiles(fileList) {
      const files = Array.from(fileList || []);
      if (files.length === 0) return;

      const statusBox = document.getElementById("importStatusBox");
      const statusTitle = document.getElementById("importStatusTitle");
      const statusDetail = document.getElementById("importStatusDetail");

      try {
        const parsedDocs = [];
        for (const file of files) {
          const text = await file.text();
          const json = JSON.parse(text);
          if (json?.type !== "FeatureCollection" || !Array.isArray(json.features)) {
            throw new Error(`File "${file.name}" bukan GeoJSON FeatureCollection yang valid.`);
          }
          parsedDocs.push({ name: file.name, json });
        }

        // Separate topology/OSM files from route-only GeoJSON files
        let topologyDoc = null;
        let routeDoc = null;

        parsedDocs.forEach(doc => {
          const roles = new Set(doc.json.features.map(f => f?.properties?.feature_role).filter(Boolean));
          if (roles.has("graph_edge") || roles.has("graph_node")) {
            topologyDoc = doc;
          } else if (roles.has("shortest_path_full") || roles.has("route_segment")) {
            routeDoc = doc;
          } else {
            // Raw Overpass Turbo / OSM LineString GeoJSON
            topologyDoc = doc;
          }
        });

        if (topologyDoc) {
          const newGraph = buildGraphFromGeoJSON(topologyDoc.json, false);
          if (newGraph.stats.vertexCount === 0 || newGraph.stats.edgeCount === 0) {
            throw new Error(`Tidak ditemukan ruas jalan LineString yang valid di "${topologyDoc.name}".`);
          }

          state.graph = newGraph;
          state.isBuiltin = false;

          // Pick default start & goal in largest component (or overridden by routeDoc below)
          const compKeys = Array.from(newGraph.stats.largestComponent);
          state.startKey = compKeys[0] || newGraph.sortedNodesList[0].key;
          state.goalKey = compKeys[compKeys.length - 1] || newGraph.sortedNodesList[newGraph.sortedNodesList.length - 1].key;
        }

        // If routeDoc was also uploaded (or uploaded alone onto current graph)
        if (routeDoc) {
          const startFeat = routeDoc.json.features.find(f => f?.properties?.feature_role === "start_point");
          const goalFeat = routeDoc.json.features.find(f => f?.properties?.feature_role === "goal_point");
          const fullFeat = routeDoc.json.features.find(f => f?.properties?.feature_role === "shortest_path_full");

          let matchedStart = null;
          let matchedGoal = null;

          if (startFeat?.geometry?.coordinates) {
            matchedStart = findNearestNodeKey(state.graph, normalizeCoord(startFeat.geometry.coordinates), false);
          } else if (fullFeat?.geometry?.coordinates?.length >= 2) {
            matchedStart = findNearestNodeKey(state.graph, normalizeCoord(fullFeat.geometry.coordinates[0]), false);
          }

          if (goalFeat?.geometry?.coordinates) {
            matchedGoal = findNearestNodeKey(state.graph, normalizeCoord(goalFeat.geometry.coordinates), false);
          } else if (fullFeat?.geometry?.coordinates?.length >= 2) {
            const coords = fullFeat.geometry.coordinates;
            matchedGoal = findNearestNodeKey(state.graph, normalizeCoord(coords[coords.length - 1]), false);
          }

          if (matchedStart) state.startKey = matchedStart;
          if (matchedGoal) state.goalKey = matchedGoal;
        }

        populateNodeSelectors();
        updateHeaderAndExportBadges();
        updateTopologyTabUI();
        applyCurrentLayout(true);
        recomputeAndRenderRoute(false);
        fitGraphToWholeGraph();

        statusBox.classList.remove("hidden", "bg-amber-500/10", "border-amber-500/30", "text-amber-200");
        statusBox.classList.add("bg-emerald-500/10", "border-emerald-500/30", "text-emerald-200");
        statusTitle.className = "font-semibold text-emerald-300";
        statusTitle.textContent = `Berhasil memuat ${parsedDocs.map(d => d.name).join(" & ")}`;
        statusDetail.textContent = `Graf aktif: ${fmtNum(state.graph.stats.vertexCount)} simpul, ${fmtNum(state.graph.stats.edgeCount)} sisi berarah (${fmtNum(state.graph.stats.onewayEdgeCount)} satu arah, ${fmtNum(state.graph.stats.twowayEdgeCount)} dua arah).`;

        showToast("Data GeoJSON berhasil diproses & divisualisasikan.", "emerald");
      } catch (err) {
        statusBox.classList.remove("hidden", "bg-emerald-500/10", "border-emerald-500/30", "text-emerald-200");
        statusBox.classList.add("bg-amber-500/10", "border-amber-500/30", "text-amber-200");
        statusTitle.className = "font-semibold text-amber-300";
        statusTitle.textContent = "Perhatian saat membaca GeoJSON";
        statusDetail.textContent = err.message || "Pastikan format berkas adalah GeoJSON valid.";
        showToast(err.message || "Gagal mem-parsing berkas GeoJSON.", "amber");
      }
    }

    // =========================================================================
    // 9. INITIALIZE BUILT-IN PALEMBANG CORRIDOR & EVENT BINDINGS
    // =========================================================================
    // 11. INITIALIZE BUILT-IN PALEMBANG CORRIDOR & EVENT BINDINGS
    // =========================================================================
    function loadBuiltinPalembangData() {
      const builtinGeoJSON = BUILTIN_GEOJSON;
      const fullGraph = buildGraphFromGeoJSON(builtinGeoJSON, true);
      const removedLabels = new Set(["B", "C", "D", "G"]);
      const removedNodes = fullGraph.sortedNodesList.filter(node => removedLabels.has(node.displayId));
      if (removedNodes.length !== removedLabels.size) {
        throw new Error("Tidak semua titik bawaan yang dipilih untuk dihapus ditemukan.");
      }
      state.graph = removeGraphNodes(fullGraph, removedNodes.map(node => node.key));
      state.isBuiltin = true;
      state.selectedInspectorKey = null;
      document.getElementById("nodeInspectorCard").classList.add("hidden");

      // Default Start: UNSRI Bukit Besar -> Default Goal: RSUP Dr. Mohammad Hoesin
      state.startKey = findNearestNodeKey(state.graph, PALEMBANG_NODES_REF.P_UNSRI.coord, true);
      state.goalKey = findNearestNodeKey(state.graph, PALEMBANG_NODES_REF.P_RSMH.coord, true);

      populateNodeSelectors();
      updateHeaderAndExportBadges();
      updateTopologyTabUI();
      applyCurrentLayout(true);
      recomputeAndRenderRoute(false);
      fitGraphToWholeGraph();
    }

    document.addEventListener("DOMContentLoaded", async () => {
      try {
        await loadPalembangData();
      } catch (error) {
        const message = `Gagal memuat data graf: ${error.message || error}`;
        document.getElementById("dijkstraIterationSummary").textContent = message;
        showToast(message, "amber");
        console.error(error);
        return;
      }
      loadBuiltinPalembangData();

      // Sidebar Tabs Switching
      document.querySelectorAll(".tab-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const target = btn.dataset.tab;
          document.querySelectorAll(".tab-btn").forEach(b => {
            b.classList.remove("active-tab", "bg-slate-800", "text-emerald-400", "border-slate-700/80", "shadow-sm", "font-semibold");
            b.classList.add("text-slate-400", "border-transparent", "font-medium");
            b.setAttribute("aria-selected", "false");
          });
          btn.classList.add("active-tab", "bg-slate-800", "text-emerald-400", "border-slate-700/80", "shadow-sm", "font-semibold");
          btn.classList.remove("text-slate-400", "border-transparent", "font-medium");
          btn.setAttribute("aria-selected", "true");

          document.querySelectorAll(".tab-panel").forEach(panel => panel.classList.add("hidden"));
          document.getElementById(`tab-${target}`).classList.remove("hidden");
        });
      });

      // Start & Goal Dropdowns
      document.getElementById("startNodeSelect").addEventListener("change", e => {
        if (!Array.from(e.target.options).some(option => option.value === e.target.value)) return;
        if (e.target.value === state.goalKey) {
          state.goalKey = state.startKey;
          document.getElementById("goalNodeSelect").value = state.goalKey;
        }
        state.startKey = e.target.value;
        recomputeAndRenderRoute(false);
      });

      document.getElementById("goalNodeSelect").addEventListener("change", e => {
        if (!Array.from(e.target.options).some(option => option.value === e.target.value)) return;
        if (e.target.value === state.startKey) {
          state.startKey = state.goalKey;
          document.getElementById("startNodeSelect").value = state.startKey;
        }
        state.goalKey = e.target.value;
        recomputeAndRenderRoute(false);
      });

      // Swap Nodes Button
      document.getElementById("swapNodesBtn").addEventListener("click", () => {
        const tmp = state.startKey;
        state.startKey = state.goalKey;
        state.goalKey = tmp;
        document.getElementById("startNodeSelect").value = state.startKey;
        document.getElementById("goalNodeSelect").value = state.goalKey;
        recomputeAndRenderRoute(true);
        showToast("Arah simpul awal & tujuan ditukar.", "sky");
      });

      // Reset to UNSRI -> RSMH
      document.getElementById("resetDefaultRouteBtn").addEventListener("click", () => {
        if (!state.isBuiltin) {
          loadBuiltinPalembangData();
          showToast("Dataset bawaan Palembang dimuat ulang (UNSRI → RSMH).", "emerald");
          return;
        }
        state.startKey = findNearestNodeKey(state.graph, PALEMBANG_NODES_REF.P_UNSRI.coord, true);
        state.goalKey = findNearestNodeKey(state.graph, PALEMBANG_NODES_REF.P_RSMH.coord, true);
        document.getElementById("startNodeSelect").value = state.startKey;
        document.getElementById("goalNodeSelect").value = state.goalKey;
        recomputeAndRenderRoute(true);
        showToast("Rute direset ke UNSRI Bukit Besar → RSMH.", "emerald");
      });

      // Node Search Input
      document.getElementById("nodeSearchInput").addEventListener("input", e => {
        renderNodeSearchResults(e.target.value);
      });
      document.getElementById("adjacencySearchInput").addEventListener("input", e => {
        renderAdjacencyList(e.target.value);
      });

      // Graph Layout Switcher: geographic layout or alternative schematic layout
      const layoutCoordBtn = document.getElementById("layoutCoordBtn");
      const layoutForceBtn = document.getElementById("layoutForceBtn");

      function setGraphLayoutMode(mode) {
        state.layoutMode = mode;
        if (mode === "coordinate") {
          layoutCoordBtn.className = "px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-500/20 text-sky-300 border border-sky-500/35 transition flex items-center gap-1.5";
          layoutForceBtn.className = "px-3 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-200 border border-transparent transition flex items-center gap-1.5";
          showToast("Tata letak: Topologi Koordinat Graf", "sky");
        } else {
          layoutForceBtn.className = "px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/35 transition flex items-center gap-1.5";
          layoutCoordBtn.className = "px-3 py-1.5 rounded-lg text-xs font-medium text-slate-400 hover:text-slate-200 border border-transparent transition flex items-center gap-1.5";
          showToast("Tata letak: Graf Alternatif", "sky");
        }
        applyCurrentLayout(true);
        fitGraphToWholeGraph();
      }

      layoutCoordBtn.addEventListener("click", () => setGraphLayoutMode("coordinate"));
      layoutForceBtn.addEventListener("click", () => setGraphLayoutMode("force"));

      // Toggle Node IDs
      document.getElementById("toggleNodeIdsCheck").addEventListener("change", e => {
        state.showNodeIds = e.target.checked;
        renderGraphScene();
      });

      // Legend Panel Collapse Toggle
      const legendToggleBtn = document.getElementById("legendPanelToggle");
      const legendPanelBody = document.getElementById("legendPanelBody");
      const legendChevron = document.getElementById("legendPanelChevron");
      if (window.innerWidth < 1024) {
        legendPanelBody.classList.add("hidden");
        legendChevron.classList.add("rotate-180");
      }
      legendToggleBtn.addEventListener("click", () => {
        legendPanelBody.classList.toggle("hidden");
        legendChevron.classList.toggle("rotate-180");
      });

      // Floating Node Inspector Buttons
      document.getElementById("closeInspectorBtn").addEventListener("click", closeNodeInspector);

      // Canvas Focus, Reset & Zoom Buttons
      document.getElementById("fitRouteBoundsBtn").addEventListener("click", fitGraphToActiveRoute);
      document.getElementById("resetViewBtn").addEventListener("click", fitGraphToWholeGraph);

      document.getElementById("zoomInBtn").addEventListener("click", () => zoomAtCenter(1.22));
      document.getElementById("zoomOutBtn").addEventListener("click", () => zoomAtCenter(0.82));

      // Drag & Drop / File Picker GeoJSON Import
      const dropZone = document.getElementById("dropZone");
      const fileInput = document.getElementById("geojsonFileInput");

      dropZone.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", e => {
        handleImportedFiles(e.target.files);
        fileInput.value = "";
      });

      dropZone.addEventListener("dragover", e => {
        e.preventDefault();
        dropZone.classList.add("border-sky-400", "bg-sky-500/10");
      });
      dropZone.addEventListener("dragleave", () => {
        dropZone.classList.remove("border-sky-400", "bg-sky-500/10");
      });
      dropZone.addEventListener("drop", e => {
        e.preventDefault();
        dropZone.classList.remove("border-sky-400", "bg-sky-500/10");
        handleImportedFiles(e.dataTransfer.files);
      });

      // GeoJSON Export Buttons
      document.getElementById("exportTopologyBtn").addEventListener("click", () => {
        downloadGeoJSONFile("topologi_graf.geojson", buildExportTopologyGeoJSON());
      });

      document.getElementById("exportRouteBtn").addEventListener("click", () => {
        downloadGeoJSONFile("rute_terpilih.geojson", buildExportRouteGeoJSON());
      });

      // Restore Built-in Dataset Button
      document.getElementById("restoreBuiltinBtn").addEventListener("click", () => {
        loadBuiltinPalembangData();
        document.getElementById("importStatusBox").classList.add("hidden");
        showToast("Graf Palembang dimuat ulang.", "emerald");
      });

      // Mobile Drawer Collapse Toggle
      const mobileToggleBtn = document.getElementById("mobileDrawerToggle");
      const mobileToggleText = document.getElementById("mobileDrawerToggleText");
      const sidebarPanel = document.getElementById("sidebarPanel");
      const mobileIcon = document.getElementById("mobileDrawerIcon");
      let mobileCollapsed = false;

      mobileToggleBtn.addEventListener("click", () => {
        mobileCollapsed = !mobileCollapsed;
        mobileToggleBtn.setAttribute("aria-expanded", String(!mobileCollapsed));
        if (mobileCollapsed) {
          sidebarPanel.style.maxHeight = "0px";
          sidebarPanel.style.height = "0px";
          sidebarPanel.style.flexBasis = "0px";
          mobileToggleText.textContent = "Tampilkan Panel";
          mobileIcon.classList.add("rotate-180");
        } else {
          const panelHeight = `${Math.round(window.innerHeight * 0.56)}px`;
          sidebarPanel.style.maxHeight = panelHeight;
          sidebarPanel.style.height = panelHeight;
          sidebarPanel.style.flexBasis = panelHeight;
          mobileToggleText.textContent = "Tutup Panel";
          mobileIcon.classList.remove("rotate-180");
        }
        setTimeout(fitGraphToWholeGraph, 320);
      });

      window.addEventListener("resize", () => {
        if (window.innerWidth >= 1024) {
          sidebarPanel.style.maxHeight = "";
          sidebarPanel.style.height = "";
          sidebarPanel.style.flexBasis = "";
        } else if (!mobileCollapsed) {
          const panelHeight = `${Math.round(window.innerHeight * 0.56)}px`;
          sidebarPanel.style.maxHeight = panelHeight;
          sidebarPanel.style.height = panelHeight;
          sidebarPanel.style.flexBasis = panelHeight;
        }
      });
    });
  