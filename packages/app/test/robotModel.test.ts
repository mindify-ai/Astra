import { memoryFiles } from '@astra/client'
import { describe, expect, it } from 'vitest'
import { demoRobotFiles } from '../src/robotics/demo'
import { formatFromPath, jointRange, parseRobot, pose, project, type RobotModel } from '../src/robotics/model'
import {
  defaultSimulator,
  RECIPES,
  SIMULATORS,
  shellQuote,
  simulatorInfo,
  viewerCommand,
} from '../src/robotics/recipes'
import { findRobotFiles, sniffXml } from '../src/robotics/scan'

const urdf = demoRobotFiles['robots/arm.urdf'] ?? ''
const mjcf = demoRobotFiles['robots/arm.xml'] ?? ''

const read = (text: string, path: string): RobotModel => {
  const r = parseRobot(text, path)
  if (!r.ok) throw new Error(r.error)
  return r.model
}

/** Where each joint's frame ends up, by joint name. */
const tips = (model: RobotModel, values: Record<string, number> = {}) =>
  Object.fromEntries(
    pose(model, values).flatMap((s) =>
      s.joint === null ? [] : [[model.joints[s.joint]?.name ?? '', s.to.map((v) => Number(v.toFixed(4)))]],
    ),
  )

describe('reading robot descriptions', () => {
  it('reads a URDF: links, joints, limits and degrees of freedom', () => {
    const m = read(urdf, 'robots/arm.urdf')
    expect(m).toMatchObject({ name: 'astra_arm', format: 'urdf', root: 'base', dof: 5, notes: [] })
    expect(m.links).toHaveLength(7)
    expect(m.joints.map((j) => [j.name, j.kind])).toEqual([
      ['shoulder_pan', 'revolute'],
      ['shoulder_lift', 'revolute'],
      ['elbow', 'revolute'],
      ['wrist_roll', 'continuous'],
      ['finger_slide', 'prismatic'],
      ['camera_mount', 'fixed'],
    ])
    expect(m.joints[2]).toMatchObject({ parent: 'upper_arm', child: 'forearm', lower: 0, upper: 2.618 })
    // A continuous joint has no position limit, so its slider covers a turn each way.
    expect(m.joints[3]).toMatchObject({ lower: null, upper: null })
    expect(jointRange(m.joints[3] as never)).toEqual([-Math.PI, Math.PI])
    expect(jointRange(m.joints[4] as never)).toEqual([0, 0.04])
  })

  it('reads the matching MJCF to the same tree', () => {
    const m = read(mjcf, 'robots/arm.xml')
    expect(m).toMatchObject({ name: 'astra_arm', format: 'mjcf', root: 'world', dof: 5 })
    expect(m.links).toEqual(['shoulder', 'upper_arm', 'forearm', 'camera', 'wrist', 'finger'])
    expect(m.joints.map((j) => j.kind)).toEqual(['revolute', 'revolute', 'revolute', 'revolute', 'prismatic'])
    // wrist_roll has no range: no limit.
    expect(m.joints[3]).toMatchObject({ name: 'wrist_roll', lower: null, upper: null })
    const a = tips(read(urdf, 'a.urdf'), { shoulder_lift: 0.5, elbow: 1, finger_slide: 0.02 })
    const b = tips(m, { shoulder_lift: 0.5, elbow: 1, finger_slide: 0.02 })
    for (const name of ['shoulder_pan', 'shoulder_lift', 'elbow', 'wrist_roll', 'finger_slide'])
      expect(b[name], name).toEqual(a[name])
  })

  it('MJCF angles are degrees unless the compiler says radians, and a body may have several joints', () => {
    const m = read(
      `<mujoco model="m"><worldbody>
        <body name="a" pos="0 0 1" euler="0 0 90">
          <joint name="x" type="slide" axis="1 0 0" range="-1 1"/>
          <joint name="yaw" axis="0 0 1" range="-90 90"/>
          <body name="b" pos="1 0 0"/>
        </body>
        <body><freejoint/></body>
      </worldbody></mujoco>`,
      'm.xml',
    )
    expect(m.joints.map((j) => [j.name, j.kind])).toEqual([
      ['x', 'prismatic'],
      ['yaw', 'revolute'],
      ['body_1_joint', 'floating'],
    ])
    expect(m.joints[1]?.upper).toBeCloseTo(Math.PI / 2)
    expect(m.joints[0]?.upper).toBe(1)
    expect(m.dof).toBe(8)
    expect(m.links).toEqual(['a', 'b', 'body_1'])
    // `a` is turned 90° about Z, so sliding along its X moves it along world Y, and `b` sits at +Y of it.
    const b = pose(m, { x: 0.5 }).find((s) => s.joint === null)
    expect(b?.from.map((v) => Number(v.toFixed(4)))).toEqual([0, 0.5, 1])
    expect(b?.to.map((v) => Number(v.toFixed(4)))).toEqual([0, 1.5, 1])
  })

  it('poses a URDF with forward kinematics', () => {
    const m = read(urdf, 'arm.urdf')
    // At rest the arm points straight up, then out along X at the wrist.
    expect(tips(m).elbow).toEqual([0, 0, 0.5])
    expect(tips(m).wrist_roll).toEqual([0.25, 0, 0.5])
    // Bending the elbow a quarter turn about Y swings the forearm's X axis down to −Z.
    expect(tips(m, { elbow: Math.PI / 2 }).wrist_roll).toEqual([0, 0, 0.25])
    // Panning the shoulder a quarter turn about Z carries X to Y.
    expect(tips(m, { shoulder_pan: Math.PI / 2 }).wrist_roll).toEqual([0, 0.25, 0.5])
    // The gripper slides along its own Y.
    expect(tips(m, { finger_slide: 0.04 }).finger_slide).toEqual([0.31, 0.04, 0.5])
  })

  it('projects the skeleton into the view box, whatever its size', () => {
    const m = read(urdf, 'arm.urdf')
    const lines = project(pose(m), -0.6, 0.35, 360)
    expect(lines).toHaveLength(6)
    for (const l of lines)
      for (const v of [l.x1, l.y1, l.x2, l.y2]) {
        expect(v).toBeGreaterThanOrEqual(24 - 1e-6)
        expect(v).toBeLessThanOrEqual(336 + 1e-6)
      }
    // Up in the scene is up on the screen: the elbow is drawn above the base.
    expect((lines[2]?.y2 ?? 0) < (lines[0]?.y1 ?? 0)).toBe(true)
    expect(project([], 0, 0, 360)).toEqual([])
  })

  it('says what it could not resolve instead of drawing something wrong', () => {
    const xacro = read(
      `<robot name="x" xmlns:xacro="http://www.ros.org/wiki/xacro">
        <link name="a"/><link name="b"/>
        <joint name="j" type="revolute"><parent link="a"/><child link="b"/>
          <origin xyz="0 0 \${height}"/><limit lower="\${-pi}" upper="1"/></joint>
        <xacro:leg side="left"/>
      </robot>`,
      'x.urdf.xacro',
    )
    expect(xacro.format).toBe('xacro')
    expect(xacro.notes.join(' ')).toMatch(/xacro template/)
    expect(xacro.notes.join(' ')).toMatch(/2 values are not plain numbers/)

    const two = read(
      `<robot name="t"><link name="a"/><link name="b"/><link name="c"/>
      <joint name="j" type="fixed"><parent link="a"/><child link="b"/></joint></robot>`,
      't.urdf',
    )
    expect(two.root).toBeNull()
    expect(pose(two)).toEqual([])
    expect(two.notes.join(' ')).toMatch(/2 links with no parent/)

    const sdf = read(
      `<sdf version="1.9"><model name="cart"><link name="chassis"/><link name="wheel"/>
        <joint name="axle" type="revolute"><parent>chassis</parent><child>wheel</child>
          <axis><xyz>0 1 0</xyz><limit><lower>-1</lower><upper>1</upper></limit></axis></joint>
      </model></sdf>`,
      'cart.sdf',
    )
    expect(sdf).toMatchObject({ name: 'cart', format: 'sdf', dof: 1, edges: [] })
    expect(sdf.joints[0]).toMatchObject({ parent: 'chassis', child: 'wheel', lower: -1, upper: 1 })

    expect(read('', 'scene.usd')).toMatchObject({ name: 'scene', format: 'usd' })
    expect(parseRobot('<package><name>x</name></package>', 'package.xml')).toEqual({
      ok: false,
      error: 'Not a robot description: the root element is <package>.',
    })
    expect(parseRobot('<robot><link', 'broken.urdf').ok).toBe(false)
  })

  it('tells formats from file names', () => {
    expect(formatFromPath('a/b/arm.URDF')).toBe('urdf')
    expect(formatFromPath('arm.urdf.xacro')).toBe('xacro')
    expect(formatFromPath('world.sdf')).toBe('sdf')
    expect(formatFromPath('scene.usda')).toBe('usd')
    expect(formatFromPath('robot.xml')).toBeNull()
    expect(sniffXml('<?xml version="1.0"?>\n<mujoco model="x">')).toBe('mjcf')
    expect(sniffXml('<robot name="x">')).toBe('urdf')
    expect(sniffXml('<launch>')).toBeNull()
  })
})

describe('finding robots in a repository', () => {
  it('finds descriptions by name and by content, and skips XML that is not a robot', async () => {
    const files = memoryFiles({
      ...demoRobotFiles,
      'package.xml': '<package/>',
      'launch/sim.launch.xml': '<launch/>',
      'worlds/empty.sdf': '<sdf version="1.9"/>',
      'assets/scene.usd': 'PXR-USDC',
      'src/main.py': 'print(1)',
      'node_modules/pkg/robot.urdf': '<robot/>',
    })
    expect(await findRobotFiles(files, '')).toEqual([
      { path: 'assets/scene.usd', format: 'usd' },
      { path: 'robots/arm.urdf', format: 'urdf' },
      { path: 'robots/arm.xml', format: 'mjcf' },
      { path: 'worlds/empty.sdf', format: 'sdf' },
    ])
  })
})

describe('simulators and recipes', () => {
  it('offers a simulator that loads the file', () => {
    expect(defaultSimulator('mjcf')).toBe('mujoco')
    expect(defaultSimulator('sdf')).toBe('gazebo')
    expect(defaultSimulator('usd')).toBe('isaac')
    expect(defaultSimulator(null)).toBe('mujoco')
    for (const s of SIMULATORS) expect(simulatorInfo[s].loads.length).toBeGreaterThan(0)
  })

  it('builds the viewer command, quoted for a shell', () => {
    expect(viewerCommand('mujoco', 'robots/arm.xml', 'mjcf')).toBe(
      'python3 -m mujoco.viewer --mjcf=robots/arm.xml',
    )
    expect(viewerCommand('mujoco', "my robots/it's.urdf", 'urdf')).toBe(
      `python3 -m mujoco.viewer --mjcf='my robots/it'\\''s.urdf'`,
    )
    expect(viewerCommand('gazebo', 'worlds/empty.sdf', 'sdf')).toBe('gz sim worlds/empty.sdf')
    expect(viewerCommand('isaac', 'robots/arm.urdf', 'urdf')).toBeNull()
    expect(viewerCommand('gazebo', 'robots/arm.xml', 'mjcf')).toBeNull()
    expect(shellQuote('a;rm -rf ~')).toBe(`'a;rm -rf ~'`)
  })

  it('never types a control character into the terminal', () => {
    // Ctrl+C then a new command, hidden in a file name.
    expect(viewerCommand('mujoco', 'a\u0003rm -rf ~\r.xml', 'mjcf')).toBeNull()
    expect(viewerCommand('mujoco', 'a\nb.xml', 'mjcf')).toBeNull()
    expect(viewerCommand('gazebo', 'a\u001b[2J.sdf', 'sdf')).toBeNull()
  })

  it('writes each goal for the chosen robot and simulator', () => {
    expect(RECIPES.map((r) => r.id)).toEqual([
      'simulate',
      'train',
      'imitate',
      'robustness',
      'convert',
      'ros2',
    ])
    for (const r of RECIPES) {
      const goal = r.goal({ path: 'robots/arm.urdf', simulator: 'isaac' })
      expect(goal, r.id).toContain('the robot in robots/arm.urdf')
      expect(goal, r.id).toContain('Isaac Lab')
      expect(r.goal({ path: null, simulator: 'mujoco' }), r.id).toContain('the robot in this repository')
    }
    expect(RECIPES.filter((r) => r.gpu).map((r) => r.id)).toEqual(['train', 'imitate', 'robustness'])
  })
})
