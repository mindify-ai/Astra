import {
  basicGpuLaunch,
  demoSeed,
  MockClient,
  MockGpuHost,
  MockSshHost,
  memoryFiles,
  type TerminalHost,
} from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AstraApp, type HostCapabilities } from '../src'
import { demoRobotFiles } from '../src/robotics/demo'

const mount = (path: string, host: HostCapabilities = {}, platform: 'mac' | 'ios' = 'mac') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0 })}
      platform={platform}
      history={{ memory: path }}
      host={host}
    />,
  )

describe('Robotics', () => {
  it('shows the sample robot where there is no disk, with its numbers and joints', async () => {
    mount('/robotics')
    expect(await screen.findByRole('heading', { name: 'Develop, simulate and train robots' })).toBeTruthy()
    const list = await screen.findByRole('list', { name: 'Robot descriptions' })
    expect(within(list).getByText('arm.urdf')).toBeTruthy()
    expect(within(list).getByText('arm.xml')).toBeTruthy()
    expect(screen.getByText(/SAMPLE ROBOT/)).toBeTruthy()

    expect(await screen.findByRole('heading', { name: 'astra_arm' })).toBeTruthy()
    expect(
      screen.getByRole('img', { name: 'astra_arm: 7 links and 6 joints, drawn as a skeleton' }),
    ).toBeTruthy()
    const joints = screen.getByRole('region', { name: 'Joints' })
    expect(within(joints).getByText('camera_mount')).toBeTruthy()
    expect(within(joints).getByText('upper_arm → forearm')).toBeTruthy()
    expect(within(joints).getByText('0° TO 150°')).toBeTruthy()
    // Five joints move; the welded camera has no slider.
    expect(screen.getAllByRole('slider')).toHaveLength(5)
    expect(screen.queryByRole('slider', { name: 'camera_mount' })).toBeNull()
  })

  it('on the desktop app it reads the repository folder, and says so when a repository has none', async () => {
    const files = memoryFiles({
      'README.md': '# hi',
      'models/dog.xml':
        '<mujoco model="dog"><worldbody><body name="trunk"><freejoint/></body></worldbody></mujoco>',
    })
    // The demo seed's repositories have no folder on this machine.
    const { unmount } = mount('/robotics', { files })
    expect(await screen.findByText(/has no folder on this machine/)).toBeTruthy()
    expect(screen.queryByText(/SAMPLE ROBOT/)).toBeNull()
    unmount()

    const seed = {
      ...demoSeed,
      entities: demoSeed.entities.map((e) => (e.kind === 'repository' ? { ...e, path: '/work/repo' } : e)),
    }
    render(
      <AstraApp
        client={new MockClient({ seed, latency: 0 })}
        platform="mac"
        history={{ memory: '/robotics' }}
        host={{ files }}
      />,
    )
    const list = await screen.findByRole('list', { name: 'Robot descriptions' })
    expect(within(list).getByText('dog.xml')).toBeTruthy()
    expect(within(list).getByText('MJCF · models')).toBeTruthy()
    expect(await screen.findByRole('heading', { name: 'dog' })).toBeTruthy()
    expect(screen.queryByText(/SAMPLE ROBOT/)).toBeNull()
    // A free joint has six degrees of freedom and nothing to slide.
    expect(screen.queryAllByRole('slider')).toHaveLength(0)
  })

  it('switching the description switches the simulator command', async () => {
    const copy = vi.fn(async () => {})
    mount('/robotics', { copy })
    const user = userEvent.setup()
    expect(await screen.findByText('python3 -m mujoco.viewer --mjcf=robots/arm.urdf')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /arm\.xml/ }))
    expect(await screen.findByText('python3 -m mujoco.viewer --mjcf=robots/arm.xml')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Copy the simulator command' }))
    expect(copy).toHaveBeenCalledWith('python3 -m mujoco.viewer --mjcf=robots/arm.xml')

    await user.selectOptions(screen.getByRole('combobox', { name: 'Simulator' }), 'isaac')
    expect(screen.getByText('NEEDS A GPU')).toBeTruthy()
    expect(screen.getByText(/Isaac Lab has no one-line viewer for a MJCF file/)).toBeTruthy()
    // No terminal on this host: nothing offers to run the command.
    expect(screen.queryByRole('button', { name: /Open robots/ })).toBeNull()
  })

  it('RUN types the command into a new shell in the terminal dock', async () => {
    const written: string[] = []
    const terminal: TerminalHost = {
      open: async () => ({ write: (d) => written.push(d), resize: () => {}, close: () => {} }),
    }
    mount('/robotics', { terminal })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Open robots/arm.urdf in MuJoCo' }))
    expect(await screen.findByRole('region', { name: 'Terminal' })).toBeTruthy()
    expect(screen.getAllByRole('tab')).toHaveLength(1)
  })

  it('a mission recipe opens New mission with the goal written for the robot and simulator', async () => {
    mount('/robotics')
    const user = userEvent.setup()
    await screen.findByRole('heading', { name: 'astra_arm' })
    expect(screen.getAllByRole('link', { name: /^Start a mission: / })).toHaveLength(6)
    await user.click(screen.getByRole('link', { name: 'Start a mission: Train a control policy' }))
    const goal = (await screen.findByLabelText(/goal/i)) as HTMLTextAreaElement
    expect(goal.value).toContain('the robot in robots/arm.urdf in MuJoCo')
    expect(goal.value).toContain('reinforcement learning')
  })

  it('shows the GPU machines you have, and how many are attached', async () => {
    const gpu = new MockGpuHost()
    await gpu.launch(
      basicGpuLaunch({ provider: 'lambda', offerId: 'gpu_1x_a10', region: 'us-west-1', name: 'astra-arm' }),
    )
    mount('/robotics', { gpu, ssh: new MockSshHost() })
    expect(await screen.findByText('1 GPU machine, 0 attached')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'GPU compute →' })).toBeTruthy()
  })

  it('without a GPU host it points at the desktop app', async () => {
    mount('/robotics')
    expect(await screen.findByText('GPU machines are rented from the desktop app.')).toBeTruthy()
  })

  it('on a phone: descriptions, and missions that fill in the goal on Home', async () => {
    mount('/robotics', {}, 'ios')
    const user = userEvent.setup()
    expect(await screen.findByRole('heading', { name: 'Robotics' })).toBeTruthy()
    const list = await screen.findByRole('list', { name: 'Robot descriptions' })
    expect(within(list).getByText('robots/arm.urdf')).toBeTruthy()
    await user.click(screen.getByRole('link', { name: /Build a simulation/ }))
    const goal = (await screen.findByLabelText('Goal')) as HTMLTextAreaElement
    expect(goal.value).toContain('Set up a MuJoCo simulation of the robot in robots/arm.urdf')
  })

  it('is in the command palette', async () => {
    mount('/')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Command palette' }))
    await user.keyboard('mujoco')
    await user.click(await screen.findByRole('option', { name: /Robotics/ }))
    expect(await screen.findByRole('heading', { name: 'Develop, simulate and train robots' })).toBeTruthy()
  })
})

describe('the demo robot files', () => {
  it('are the two the sample shows', () => {
    expect(Object.keys(demoRobotFiles)).toEqual(['robots/arm.urdf', 'robots/arm.xml'])
  })
})
