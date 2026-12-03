/**
 * Simulators and mission recipes for the Robotics screen. A recipe is a goal written for you: it opens New
 * mission with the robot and the simulator filled in, and the agents do the work on their runner node.
 */

import type { RobotFormat } from './model'

export type Simulator = 'mujoco' | 'isaac' | 'gazebo' | 'genesis'

export interface SimulatorInfo {
  name: string
  /** One line on what it is good at. */
  summary: string
  /** Needs a GPU to run at all (not just to run fast). */
  needsGpu: boolean
  /** Descriptions it loads directly. */
  loads: readonly RobotFormat[]
}

export const SIMULATORS: readonly Simulator[] = ['mujoco', 'isaac', 'gazebo', 'genesis']

export const simulatorInfo: Record<Simulator, SimulatorInfo> = {
  mujoco: {
    name: 'MuJoCo',
    summary: 'Fast, accurate contact physics on the CPU; MJX runs the same models on a GPU.',
    needsGpu: false,
    loads: ['mjcf', 'urdf'],
  },
  isaac: {
    name: 'Isaac Lab',
    summary: 'Thousands of parallel environments with rendering, on an NVIDIA RTX GPU.',
    needsGpu: true,
    loads: ['usd', 'urdf', 'mjcf'],
  },
  gazebo: {
    name: 'Gazebo',
    summary: 'Sensors, worlds and ROS 2 integration for whole-system tests.',
    needsGpu: false,
    loads: ['sdf', 'urdf'],
  },
  genesis: {
    name: 'Genesis',
    summary: 'GPU-parallel rigid and soft-body physics from Python.',
    needsGpu: false,
    loads: ['mjcf', 'urdf'],
  },
}

/** The simulator to offer first for a description. */
export function defaultSimulator(format: RobotFormat | null): Simulator {
  if (format === 'sdf') return 'gazebo'
  if (format === 'usd') return 'isaac'
  return 'mujoco'
}

/** Quotes a path for a POSIX shell (the terminal dock types the command for you). */
export function shellQuote(text: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * The command that opens `path` in a simulator's own viewer on this machine, or null when the simulator has no
 * one-line viewer for that kind of file. The simulator must already be installed.
 */
export function viewerCommand(simulator: Simulator, path: string, format: RobotFormat): string | null {
  // The command is typed into a terminal, where a control character in a file name would act as a key press.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (/[\u0000-\u001f\u007f]/.test(path)) return null
  const file = shellQuote(path)
  if (simulator === 'mujoco' && (format === 'mjcf' || format === 'urdf'))
    return `python3 -m mujoco.viewer --mjcf=${file}`
  if (simulator === 'gazebo' && format === 'sdf') return `gz sim ${file}`
  return null
}

export interface RecipeContext {
  /** The robot description's path in the repository; null when none is chosen. */
  path: string | null
  simulator: Simulator
}

export interface Recipe {
  id: string
  title: string
  summary: string
  /** Worth running on a GPU machine. */
  gpu: boolean
  goal: (ctx: RecipeContext) => string
}

const robot = (ctx: RecipeContext) => (ctx.path ? `the robot in ${ctx.path}` : 'the robot in this repository')
const sim = (ctx: RecipeContext) => simulatorInfo[ctx.simulator].name

export const RECIPES: readonly Recipe[] = [
  {
    id: 'simulate',
    title: 'Build a simulation',
    summary: 'Load the robot, add a ground plane, and prove it stands still.',
    gpu: false,
    goal: (ctx) =>
      `Set up a ${sim(ctx)} simulation of ${robot(ctx)}. Load it over a ground plane, add a headless script that holds the default pose for 1,000 steps, and a test that fails if the robot falls over or a joint leaves its limits. Say in the README how to run both.`,
  },
  {
    id: 'train',
    title: 'Train a control policy',
    summary: 'Reinforcement learning with parallel environments, checkpoints and a reward curve.',
    gpu: true,
    goal: (ctx) =>
      `Write a reinforcement learning training script (PPO) for ${robot(ctx)} in ${sim(ctx)}, with parallel environments on the GPU when one is present, a checkpoint at a fixed interval, TensorBoard logs and a --smoke flag that runs end to end in under two minutes. Run the smoke test first. Then start the full run and report the reward curve, the wall-clock time and where the checkpoints are.`,
  },
  {
    id: 'imitate',
    title: 'Train from demonstrations',
    summary: 'Fit a policy to recorded episodes and score it in simulation.',
    gpu: true,
    goal: (ctx) =>
      `Add imitation learning for ${robot(ctx)}: a loader for the demonstration episodes in this repository, a training script for a behaviour-cloning policy with checkpoints and TensorBoard logs, and an evaluation script that rolls the policy out in ${sim(ctx)} and reports the success rate. If there are no episodes yet, say what format the loader expects and stop there.`,
  },
  {
    id: 'robustness',
    title: 'Check sim-to-real robustness',
    summary: 'Randomise mass, friction, motor strength and delay, and see what breaks.',
    gpu: true,
    goal: (ctx) =>
      `Evaluate the latest policy checkpoint for ${robot(ctx)} in ${sim(ctx)} under domain randomisation: link masses, ground friction, motor strength and action delay, each varied on its own and then together. Report the success rate for each case in a table and name the perturbation that hurts most.`,
  },
  {
    id: 'convert',
    title: 'Convert the description',
    summary: 'Port the robot to another format and check nothing was lost.',
    gpu: false,
    goal: (ctx) =>
      `Convert ${robot(ctx)} to the format ${sim(ctx)} loads best, keeping the original file. Add a check that the link and joint counts, joint limits and total mass match between the two files, and fix what does not.`,
  },
  {
    id: 'ros2',
    title: 'Bring it up in ROS 2',
    summary: 'A launch file, robot_state_publisher and ros2_control, checked in simulation.',
    gpu: false,
    goal: (ctx) =>
      `Create a ROS 2 bring-up package for ${robot(ctx)}: a launch file that starts robot_state_publisher and a ros2_control controller manager with a joint trajectory controller, plus a launch test that brings it up in ${sim(ctx)} and checks every joint state is published.`,
  },
]
