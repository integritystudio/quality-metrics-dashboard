import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import type * as XyFlow from '@xyflow/react';

type MockNode = {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

type MockEdge = {
  id: string;
  source: string;
  target: string;
}

type ReactFlowProps = {
  nodes?: MockNode[];
  edges?: MockEdge[];
  onNodeClick?: (event: unknown, node: MockNode) => void;
  nodeTypes?: Record<string, (props: { data: Record<string, unknown> }) => ReactNode>;
  children?: ReactNode;
}

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof XyFlow>();
  return {
    ...actual,
    ReactFlow: ({ nodes, edges, onNodeClick, nodeTypes, children }: ReactFlowProps) => (
      <div data-testid="reactflow">
        {(nodes ?? []).map((n) => {
          const NodeComp = nodeTypes?.[n.type];
          return (
            <div
              key={n.id}
              data-testid={`rf-node-${n.id}`}
              data-x={n.position.x}
              data-y={n.position.y}
              onClick={() => onNodeClick?.({}, n)}
            >
              {NodeComp ? <NodeComp data={n.data} /> : n.id}
            </div>
          );
        })}
        {(edges ?? []).map((e) => (
          <div
            key={e.id}
            data-testid={`rf-edge-${e.id}`}
            data-source={e.source}
            data-target={e.target}
          />
        ))}
        {children}
      </div>
    ),
    MiniMap: () => <div data-testid="minimap" />,
    Controls: () => <div data-testid="controls" />,
    Background: () => null,
    Handle: () => null,
  };
});

import {
  WorkflowGraphView,
  applyClusterCollapse,
  clusterNodeId,
  extractClusterIds,
  MAX_ELK_NODES,
  MINIMAP_THRESHOLD,
  NODE_WIDTH,
} from '../components/WorkflowGraph.js';
import { makeNode, makeEdge, makeGraph, makeChainGraph, makeClusteredGraph } from './workflow-fixtures.js';
import { defined } from './support/defined.js';

afterEach(cleanup);

const LAYOUT_CHAIN_SIZE = 4;

const twoNodeGraph = makeGraph({
  nodes: [
    makeNode({ id: 'node-1', label: 'planner' }),
    makeNode({ id: 'node-2', label: 'executor' }),
  ],
  edges: [makeEdge({ id: 'edge-1', source: 'node-1', target: 'node-2' })],
  rootNodeId: 'node-1',
});

function readPosition(element: HTMLElement): { x: number; y: number } {
  return { x: Number(element.dataset.x), y: Number(element.dataset.y) };
}

async function findLaidOutNode(nodeId: string): Promise<{ x: number; y: number }> {
  return readPosition(await screen.findByTestId(`rf-node-${nodeId}`));
}

describe('WorkflowGraphView', () => {
  it('renders container with role=img and aria-label', () => {
    render(<WorkflowGraphView graph={twoNodeGraph} />);
    expect(screen.getByRole('img', { name: 'Agent workflow graph' })).toBeInTheDocument();
  });

  it('renders correct number of nodes', async () => {
    const graph = makeChainGraph(LAYOUT_CHAIN_SIZE, 'agent', 'linear');
    render(<WorkflowGraphView graph={graph} />);
    expect(await screen.findAllByTestId(/^rf-node-/)).toHaveLength(graph.nodes.length);
  });

  it('node displays agent label', async () => {
    const graph = makeGraph({
      nodes: [makeNode({ id: 'node-1', label: 'planner' })],
    });
    render(<WorkflowGraphView graph={graph} />);
    expect(await screen.findByText('planner')).toBeInTheDocument();
  });

  it('node displays Good score badge text for score >= 0.7', async () => {
    const graph = makeGraph({
      nodes: [makeNode({ id: 'node-1', evaluationScore: 0.85 })],
    });
    render(<WorkflowGraphView graph={graph} />);
    expect(await screen.findByText('Good')).toBeInTheDocument();
  });

  it('node displays tool count', async () => {
    const graph = makeGraph({
      nodes: [makeNode({ id: 'node-1', toolCallCount: 5 })],
    });
    render(<WorkflowGraphView graph={graph} />);
    expect(await screen.findByText('5 tools')).toBeInTheDocument();
  });

  it('shows Controls always', () => {
    render(<WorkflowGraphView graph={twoNodeGraph} />);
    expect(screen.getByTestId('controls')).toBeInTheDocument();
  });

  it('shows MiniMap from the node threshold up', () => {
    render(<WorkflowGraphView graph={makeChainGraph(MINIMAP_THRESHOLD, 'agent', 'linear')} />);
    expect(screen.getByTestId('minimap')).toBeInTheDocument();
  });

  it('hides MiniMap below the node threshold', async () => {
    render(<WorkflowGraphView graph={makeChainGraph(MINIMAP_THRESHOLD - 1, 'agent', 'linear')} />);
    await findLaidOutNode('agent-0');
    expect(screen.queryByTestId('minimap')).not.toBeInTheDocument();
  });

  it('shows simplified fallback for single_agent shape with 1 node and no ReactFlow', () => {
    const graph = makeGraph({
      nodes: [makeNode({ id: 'node-1', label: 'solo-agent' })],
      workflowShape: 'single_agent',
      rootNodeId: 'node-1',
    });
    render(<WorkflowGraphView graph={graph} />);
    expect(screen.queryByTestId('reactflow')).not.toBeInTheDocument();
    expect(screen.getByText(/solo-agent/)).toBeInTheDocument();
  });

  it('fires onNodeClick with the correct nodeId when a node is clicked', async () => {
    const onNodeClick = vi.fn();
    render(<WorkflowGraphView graph={twoNodeGraph} onNodeClick={onNodeClick} />);
    fireEvent.click(await screen.findByTestId('rf-node-node-1'));
    expect(onNodeClick).toHaveBeenCalledWith('node-1');
  });

  it('renders without error when graph has 0 nodes and 0 edges', () => {
    const graph = makeGraph({ nodes: [], edges: [], rootNodeId: null });
    expect(() => render(<WorkflowGraphView graph={graph} />)).not.toThrow();
  });
});

const ST_G5_OVERSIZE_GRAPH_SIZE = MAX_ELK_NODES + 1;
const ST_G5_DEEP_CHAIN_SIZE = 20;
const ST_G5_DISCONNECTED_SIZE = 10;

describe('WorkflowGraphView stress', () => {
  // graphs with more than MAX_ELK_NODES render a degraded list fallback
  // instead of the laid-out graph.
  it('renders a graph over the ELK node limit as the degraded list fallback', () => {
    const graph = makeChainGraph(ST_G5_OVERSIZE_GRAPH_SIZE, 'agent', 'branching');

    render(<WorkflowGraphView graph={graph} />);

    // Should show the oversize fallback heading instead of ReactFlow nodes
    expect(screen.getByText(`Graph too large to render (${ST_G5_OVERSIZE_GRAPH_SIZE} agents)`)).toBeInTheDocument();
    // All agent labels should appear in the fallback list
    expect(screen.getByText(/agent-0 —/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`agent-${ST_G5_OVERSIZE_GRAPH_SIZE - 1} —`))).toBeInTheDocument();
  });

  it('renders deeply nested delegation chain without error', async () => {
    const graph = makeChainGraph(ST_G5_DEEP_CHAIN_SIZE, 'delegate', 'linear');

    render(<WorkflowGraphView graph={graph} />);

    expect(await screen.findAllByTestId(/^rf-node-delegate-/)).toHaveLength(ST_G5_DEEP_CHAIN_SIZE);
    expect(screen.getByTestId('rf-node-delegate-0')).toBeInTheDocument();
    expect(screen.getByTestId(`rf-node-delegate-${ST_G5_DEEP_CHAIN_SIZE - 1}`)).toBeInTheDocument();
  });

  it('renders without crash when rootNodeId is null (missing parent span inference fallback)', async () => {
    const nodes = Array.from({ length: 5 }, (_, i) =>
      makeNode({ id: `node-${i}`, label: `orphan-${i}` })
    );
    const graph = makeGraph({ nodes, rootNodeId: null, workflowShape: 'branching' });

    render(<WorkflowGraphView graph={graph} />);
    expect(await screen.findAllByTestId(/^rf-node-/)).toHaveLength(nodes.length);
  });

  it('renders disconnected nodes (no edges) at distinct positions', async () => {
    const nodes = Array.from({ length: ST_G5_DISCONNECTED_SIZE }, (_, i) =>
      makeNode({ id: `orphan-${i}`, label: `isolated-${i}` })
    );
    const graph = makeGraph({ nodes, rootNodeId: 'orphan-0', workflowShape: 'branching' });

    render(<WorkflowGraphView graph={graph} />);

    const elements = await screen.findAllByTestId(/^rf-node-/);
    expect(elements).toHaveLength(ST_G5_DISCONNECTED_SIZE);
    const positions = elements.map(element => readPosition(element));
    const distinct = new Set(positions.map(({ x, y }) => `${x},${y}`));
    expect(distinct.size).toBe(ST_G5_DISCONNECTED_SIZE);
  });

  it('renders two graphs in the same DOM without node state leakage between instances', async () => {
    const graphA = makeGraph({
      nodes: [makeNode({ id: 'a-1', label: 'alpha' }), makeNode({ id: 'a-2', label: 'beta' })],
      edges: [makeEdge({ id: 'ea-1', source: 'a-1', target: 'a-2' })],
      rootNodeId: 'a-1',
    });
    const graphB = makeGraph({
      nodes: [makeNode({ id: 'b-1', label: 'gamma' }), makeNode({ id: 'b-2', label: 'delta' })],
      edges: [makeEdge({ id: 'eb-1', source: 'b-1', target: 'b-2' })],
      rootNodeId: 'b-1',
    });

    const { unmount: unmountA } = render(<WorkflowGraphView graph={graphA} />);
    render(<WorkflowGraphView graph={graphB} />);

    expect(await screen.findByTestId('rf-node-a-1')).toBeInTheDocument();
    expect(await screen.findByTestId('rf-node-b-1')).toBeInTheDocument();

    unmountA();
    expect(screen.queryByTestId('rf-node-a-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('rf-node-b-1')).toBeInTheDocument();
  });
});

describe('WorkflowGraphView layout', () => {
  it('ranks a delegation chain top to bottom, each agent below the one that handed off to it', async () => {
    const graph = makeChainGraph(LAYOUT_CHAIN_SIZE, 'step', 'linear');
    render(<WorkflowGraphView graph={graph} />);

    const positions = await Promise.all(graph.nodes.map(n => findLaidOutNode(n.id)));

    for (let i = 1; i < positions.length; i++) {
      expect(defined(positions[i]).y).toBeGreaterThan(defined(positions[i - 1]).y);
    }
  });

  it('places sibling delegates on one rank below their parent, side by side', async () => {
    const graph = makeGraph({
      nodes: [
        makeNode({ id: 'root', label: 'planner' }),
        makeNode({ id: 'left', label: 'researcher' }),
        makeNode({ id: 'right', label: 'writer' }),
      ],
      edges: [
        makeEdge({ id: 'root->left', source: 'root', target: 'left' }),
        makeEdge({ id: 'root->right', source: 'root', target: 'right' }),
      ],
      rootNodeId: 'root',
      workflowShape: 'branching',
    });
    render(<WorkflowGraphView graph={graph} />);

    const root = await findLaidOutNode('root');
    const left = await findLaidOutNode('left');
    const right = await findLaidOutNode('right');

    expect(left.y).toBeGreaterThan(root.y);
    expect(right.y).toBe(left.y);
    expect(Math.abs(right.x - left.x)).toBeGreaterThanOrEqual(NODE_WIDTH);
  });

  it('lays out a delegation cycle on separate ranks', async () => {
    const graph = makeGraph({
      nodes: [makeNode({ id: 'caller', label: 'caller' }), makeNode({ id: 'callee', label: 'callee' })],
      edges: [
        makeEdge({ id: 'caller->callee', source: 'caller', target: 'callee' }),
        makeEdge({ id: 'callee->caller', source: 'callee', target: 'caller' }),
      ],
      rootNodeId: 'caller',
      workflowShape: 'branching',
    });
    render(<WorkflowGraphView graph={graph} />);

    const caller = await findLaidOutNode('caller');
    const callee = await findLaidOutNode('callee');

    expect(callee.y).not.toBe(caller.y);
  });

  it('ranks a collapsed cluster above the agents it hands off to', async () => {
    render(<WorkflowGraphView graph={makeClusteredGraph(['alpha', 'beta'], 2)} />);
    fireEvent.click(await screen.findByRole('button', { name: /▼ alpha/ }));

    const cluster = await findLaidOutNode(clusterNodeId('alpha'));
    const firstBeta = await findLaidOutNode('beta-node-0');
    const secondBeta = await findLaidOutNode('beta-node-1');

    expect(firstBeta.y).toBeGreaterThan(cluster.y);
    expect(secondBeta.y).toBeGreaterThan(firstBeta.y);
  });

  it('keeps every edge with its source and target after layout', async () => {
    const graph = makeChainGraph(LAYOUT_CHAIN_SIZE, 'step', 'linear');
    render(<WorkflowGraphView graph={graph} />);

    const rendered = await Promise.all(graph.edges.map(async edge => ({
      edge,
      element: await screen.findByTestId(`rf-edge-${edge.id}`),
    })));
    for (const { edge, element } of rendered) {
      expect(element).toHaveAttribute('data-source', edge.source);
      expect(element).toHaveAttribute('data-target', edge.target);
    }
  });
});

describe('extractClusterIds', () => {
  it('returns empty array when no nodes have clusterId', () => {
    const nodes = [makeNode({ id: 'a' }), makeNode({ id: 'b' })];
    expect(extractClusterIds(nodes)).toEqual([]);
  });

  it('returns sorted unique cluster ids', () => {
    const nodes = [
      makeNode({ id: 'a', clusterId: 'beta' }),
      makeNode({ id: 'b', clusterId: 'alpha' }),
      makeNode({ id: 'c', clusterId: 'beta' }),
      makeNode({ id: 'd' }),
    ];
    expect(extractClusterIds(nodes)).toEqual(['alpha', 'beta']);
  });
});

describe('applyClusterCollapse', () => {
  const nodeA = makeNode({ id: 'a', clusterId: 'c1' });
  const nodeB = makeNode({ id: 'b', clusterId: 'c1' });
  const nodeC = makeNode({ id: 'c' }); // no cluster
  const edgeAB = makeEdge({ id: 'ab', source: 'a', target: 'b' });
  const edgeBC = makeEdge({ id: 'bc', source: 'b', target: 'c' });
  const nodes = [nodeA, nodeB, nodeC];
  const edges = [edgeAB, edgeBC];

  it('returns original nodes/edges when no clusters collapsed', () => {
    const result = applyClusterCollapse(nodes, edges, new Set());
    expect(result.nodes).toHaveLength(nodes.length);
    expect(result.edges).toHaveLength(edges.length);
  });

  it('replaces cluster members with a single synthetic node', () => {
    const result = applyClusterCollapse(nodes, edges, new Set(['c1']));
    expect(result.nodes.map(n => n.id)).toEqual(['c', clusterNodeId('c1')]);
  });

  it('drops intra-cluster edges and reroutes external edges to cluster node', () => {
    const result = applyClusterCollapse(nodes, edges, new Set(['c1']));
    // a->b is gone; b->c now leaves from the cluster node
    expect(result.edges).toEqual([expect.objectContaining({ source: clusterNodeId('c1'), target: 'c' })]);
  });

  it('deduplicates rerouted edges when multiple members have same external connection', () => {
    const nodeA2 = makeNode({ id: 'a2', clusterId: 'c1' });
    const edgeA2C = makeEdge({ id: 'a2c', source: 'a2', target: 'c' });
    const result = applyClusterCollapse(
      [nodeA, nodeB, nodeA2, nodeC],
      [edgeAB, edgeBC, edgeA2C],
      new Set(['c1']),
    );
    // Both b->c and a2->c reroute to cluster_node->c — should be deduped to 1 edge
    expect(result.edges).toHaveLength(1);
    expect(defined(result.edges[0]).target).toBe('c');
  });

  it('aggregates hasError: true when any member has error', () => {
    const errNode = makeNode({ id: 'a', clusterId: 'c1', hasError: true });
    const okNode = makeNode({ id: 'b', clusterId: 'c1', hasError: false });
    const result = applyClusterCollapse([errNode, okNode], [], new Set(['c1']));
    const clusterNode = result.nodes.find(n => n.id === clusterNodeId('c1'));
    expect(clusterNode?.hasError).toBe(true);
  });

  it('averages evaluationScore across cluster members', () => {
    const MEMBER_SCORES = { n1: 0.8, n2: 0.6 };
    const n1 = makeNode({ id: 'n1', clusterId: 'cx', evaluationScore: MEMBER_SCORES.n1 });
    const n2 = makeNode({ id: 'n2', clusterId: 'cx', evaluationScore: MEMBER_SCORES.n2 });
    const result = applyClusterCollapse([n1, n2], [], new Set(['cx']));
    const clusterNode = result.nodes.find(n => n.id === clusterNodeId('cx'));
    expect(clusterNode?.evaluationScore).toBeCloseTo((MEMBER_SCORES.n1 + MEMBER_SCORES.n2) / 2);
  });

  it('sets evaluationScore to null when all members have null score', () => {
    const n1 = makeNode({ id: 'n1', clusterId: 'cx', evaluationScore: null });
    const n2 = makeNode({ id: 'n2', clusterId: 'cx', evaluationScore: null });
    const result = applyClusterCollapse([n1, n2], [], new Set(['cx']));
    const clusterNode = result.nodes.find(n => n.id === clusterNodeId('cx'));
    expect(clusterNode?.evaluationScore).toBeNull();
  });
});

describe('WorkflowGraphView keyboard accessibility', () => {
  async function renderInteractive() {
    const onNodeClick = vi.fn();
    render(<WorkflowGraphView graph={twoNodeGraph} onNodeClick={onNodeClick} />);
    const node = await screen.findByRole('button', { name: /Agent: planner/ });
    return { onNodeClick, node };
  }

  it('renders interactive nodes as focusable buttons when onNodeClick is provided', async () => {
    const { node } = await renderInteractive();
    expect(node).toHaveAttribute('tabindex', '0');
  });

  it('fires onNodeClick with the node id on Enter', async () => {
    const { onNodeClick, node } = await renderInteractive();
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(onNodeClick).toHaveBeenCalledWith('node-1');
  });

  it('fires onNodeClick with the node id on Space', async () => {
    const { onNodeClick, node } = await renderInteractive();
    fireEvent.keyDown(node, { key: ' ' });
    expect(onNodeClick).toHaveBeenCalledWith('node-1');
  });

  it('does not fire onNodeClick for other keys', async () => {
    const { onNodeClick, node } = await renderInteractive();
    fireEvent.keyDown(node, { key: 'Escape' });
    fireEvent.keyDown(node, { key: 'a' });
    expect(onNodeClick).not.toHaveBeenCalled();
  });

  it('renders nodes as non-focusable groups when onNodeClick is absent', async () => {
    render(<WorkflowGraphView graph={twoNodeGraph} />);
    const node = await screen.findByRole('group', { name: /Agent: planner/ });
    expect(node).not.toHaveAttribute('tabindex');
    expect(screen.queryByRole('button', { name: /Agent: planner/ })).not.toBeInTheDocument();
  });

  it('keeps dimmed (filtered-out) nodes out of the tab order', async () => {
    const onNodeClick = vi.fn();
    render(
      <WorkflowGraphView
        graph={twoNodeGraph}
        onNodeClick={onNodeClick}
        selectedAgents={new Set(['node-1'])}
      />
    );
    await screen.findByRole('button', { name: /Agent: planner/ });
    // node-2 is dimmed: not a button, no tab stop
    const dimmed = screen.getByRole('group', { name: /Agent: executor/ });
    expect(dimmed).not.toHaveAttribute('tabindex');
  });

  it('fires onNodeClick with the synthetic cluster id on Enter for collapsed cluster nodes', async () => {
    const clustered = makeClusteredGraph(['grp'], 2);
    const onNodeClick = vi.fn();
    render(<WorkflowGraphView graph={clustered} onNodeClick={onNodeClick} />);
    fireEvent.click(screen.getByRole('button', { name: /▼ grp/ }));
    const clusterNode = await screen.findByRole('button', { name: /Cluster: grp/ });
    fireEvent.keyDown(clusterNode, { key: 'Enter' });
    expect(onNodeClick).toHaveBeenCalledWith(clusterNodeId('grp'));
  });
});

describe('WorkflowGraphView cluster toggle UI', () => {
  it('renders cluster toggle buttons when graph has clustered nodes', () => {
    render(<WorkflowGraphView graph={makeClusteredGraph(['alpha', 'beta'], 2)} />);
    expect(screen.getByRole('button', { name: /▼ alpha/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /▼ beta/ })).toBeInTheDocument();
  });

  it('does not render cluster controls when graph has no clustered nodes', async () => {
    render(<WorkflowGraphView graph={twoNodeGraph} />);
    await findLaidOutNode('node-1');
    expect(screen.queryByRole('group', { name: 'Cluster toggles' })).not.toBeInTheDocument();
  });

  /** Waits for the first layout before clicking, so the members' absence afterwards is the collapse's doing. */
  async function renderAndCollapse() {
    render(<WorkflowGraphView graph={makeClusteredGraph(['grp'], 2)} />);
    await findLaidOutNode('grp-node-0');
    fireEvent.click(screen.getByRole('button', { name: /▼ grp/ }));
    await findLaidOutNode(clusterNodeId('grp'));
  }

  it('collapses a cluster when its toggle button is clicked', async () => {
    await renderAndCollapse();
    expect(screen.queryByTestId('rf-node-grp-node-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rf-node-grp-node-1')).not.toBeInTheDocument();
  });

  it('expands a cluster when its toggle button is clicked again', async () => {
    await renderAndCollapse();
    fireEvent.click(screen.getByRole('button', { name: /▶ grp/ }));
    expect(await screen.findByTestId('rf-node-grp-node-0')).toBeInTheDocument();
    expect(screen.getByTestId('rf-node-grp-node-1')).toBeInTheDocument();
  });
});
