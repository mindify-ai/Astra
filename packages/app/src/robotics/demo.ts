/**
 * A small robot arm for the web demo and tests, where there is no disk to scan: three turning joints, a
 * sliding gripper and a welded camera, as URDF and as the matching MJCF.
 */
export const demoRobotFiles: Record<string, string> = {
  'robots/arm.urdf': `<?xml version="1.0"?>
<robot name="astra_arm">
  <link name="base"/>
  <link name="shoulder"/>
  <link name="upper_arm"/>
  <link name="forearm"/>
  <link name="wrist"/>
  <link name="finger"/>
  <link name="camera"/>
  <joint name="shoulder_pan" type="revolute">
    <parent link="base"/>
    <child link="shoulder"/>
    <origin xyz="0 0 0.12" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-3.1416" upper="3.1416" effort="40" velocity="2"/>
  </joint>
  <joint name="shoulder_lift" type="revolute">
    <parent link="shoulder"/>
    <child link="upper_arm"/>
    <origin xyz="0 0 0.08" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.5708" upper="1.5708" effort="40" velocity="2"/>
  </joint>
  <joint name="elbow" type="revolute">
    <parent link="upper_arm"/>
    <child link="forearm"/>
    <origin xyz="0 0 0.3" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="0" upper="2.618" effort="30" velocity="2"/>
  </joint>
  <joint name="wrist_roll" type="continuous">
    <parent link="forearm"/>
    <child link="wrist"/>
    <origin xyz="0.25 0 0" rpy="0 0 0"/>
    <axis xyz="1 0 0"/>
  </joint>
  <joint name="finger_slide" type="prismatic">
    <parent link="wrist"/>
    <child link="finger"/>
    <origin xyz="0.06 0 0" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="0" upper="0.04" effort="10" velocity="0.1"/>
  </joint>
  <joint name="camera_mount" type="fixed">
    <parent link="forearm"/>
    <child link="camera"/>
    <origin xyz="0.1 0 0.05" rpy="0 0 0"/>
  </joint>
</robot>
`,
  'robots/arm.xml': `<mujoco model="astra_arm">
  <compiler angle="radian"/>
  <worldbody>
    <body name="shoulder" pos="0 0 0.12">
      <joint name="shoulder_pan" axis="0 0 1" range="-3.1416 3.1416"/>
      <body name="upper_arm" pos="0 0 0.08">
        <joint name="shoulder_lift" axis="0 1 0" range="-1.5708 1.5708"/>
        <body name="forearm" pos="0 0 0.3">
          <joint name="elbow" axis="0 1 0" range="0 2.618"/>
          <body name="camera" pos="0.1 0 0.05"/>
          <body name="wrist" pos="0.25 0 0">
            <joint name="wrist_roll" axis="1 0 0"/>
            <body name="finger" pos="0.06 0 0">
              <joint name="finger_slide" type="slide" axis="0 1 0" range="0 0.04"/>
            </body>
          </body>
        </body>
      </body>
    </body>
  </worldbody>
</mujoco>
`,
}
