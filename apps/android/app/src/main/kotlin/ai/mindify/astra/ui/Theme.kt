package ai.mindify.astra.ui

import ai.mindify.astra.R
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

// Mindify AI Frontier in Compose: the tokens (generated, Tokens.kt) and the few primitives these screens need.

val LocalColors = staticCompositionLocalOf { AstraColors.darkFrontier }

@Composable
fun AstraTheme(content: @Composable () -> Unit) {
    val colors = if (isSystemInDarkTheme()) AstraColors.darkFrontier else AstraColors.lightFrontier
    CompositionLocalProvider(LocalColors provides colors, content = content)
}

private val barlow = FontFamily(
    Font(R.font.barlow_400, FontWeight.W400),
    Font(R.font.barlow_500, FontWeight.W500),
    Font(R.font.barlow_600, FontWeight.W600),
)
private val geistMono = FontFamily(Font(R.font.geist_mono_500, FontWeight.W500))

fun AstraTextStyle.style(color: Color) = TextStyle(
    color = color,
    fontFamily = if (font == AstraFont.GeistMono500) geistMono else barlow,
    fontWeight = when (font) {
        AstraFont.Barlow400 -> FontWeight.W400
        AstraFont.Barlow500, AstraFont.GeistMono500 -> FontWeight.W500
        AstraFont.Barlow600 -> FontWeight.W600
    },
    fontSize = size.sp,
    lineHeight = lineHeight.sp,
    letterSpacing = tracking.em,
)

@Composable
fun Text(
    text: String,
    style: AstraTextStyle,
    modifier: Modifier = Modifier,
    color: Color = LocalColors.current.ink,
    maxLines: Int = Int.MAX_VALUE,
) = BasicText(text, modifier, style.style(color), overflow = TextOverflow.Ellipsis, maxLines = maxLines)

/** The capitals voice. TalkBack reads the words as written, not letter by letter. */
@Composable
fun Capitals(
    text: String,
    style: AstraTextStyle,
    modifier: Modifier = Modifier,
    color: Color = LocalColors.current.ink,
    maxLines: Int = Int.MAX_VALUE,
) = Text(
    text.uppercase(),
    style,
    modifier.semantics { contentDescription = text },
    color,
    maxLines,
)

/** Status: always a dot and words. */
@Composable
fun SpecStatus(text: String, color: Color, dot: Color = color, modifier: Modifier = Modifier) {
    Row(modifier, Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).background(dot, CircleShape))
        Capitals(text, AstraTextStyle.Spec, color = color, maxLines = 1)
    }
}

@Composable
fun Status(text: String, color: Color, modifier: Modifier = Modifier) {
    Row(modifier, Arrangement.spacedBy(8.dp)) {
        Box(Modifier.padding(top = 8.dp).size(6.dp).background(color, CircleShape))
        Text(text, AstraTextStyle.BodySm, color = color)
    }
}

@Composable
fun Button(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = true,
    enabled: Boolean = true,
    // What a screen reader says, when the words on the button need the rest of the screen to make sense.
    description: String = text,
) {
    val colors = LocalColors.current
    val touch = remember { MutableInteractionSource() }
    val pressed by touch.collectIsPressedAsState()
    val ground = when {
        primary && enabled -> if (pressed) colors.inkMuted else colors.invert
        primary -> colors.lineStrong
        else -> if (pressed) colors.surfaceRaised else Color.Transparent
    }
    val label = when {
        primary -> colors.onInvert
        enabled -> colors.ink
        else -> colors.inkMuted
    }
    Box(
        modifier
            .heightIn(min = 52.dp)
            .background(ground)
            .then(if (primary) Modifier else Modifier.border(2.dp, if (enabled) colors.ink else colors.lineStrong))
            .clickable(touch, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 24.dp, vertical = 12.dp),
        Alignment.Center,
    ) { Text(text.uppercase(), AstraTextStyle.Label, Modifier.semantics { contentDescription = description }, label) }
}

/** A quiet button in the capitals voice, 48dp to the touch. */
@Composable
fun TextButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier.heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick),
        Alignment.CenterStart,
    ) { Capitals(text, AstraTextStyle.Label, color = LocalColors.current.inkMuted) }
}

@Composable
fun Field(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    keyboard: KeyboardOptions = KeyboardOptions.Default,
) {
    val colors = LocalColors.current
    Column(modifier, Arrangement.spacedBy(8.dp)) {
        // The field says its own name to a screen reader, so the words above it stay quiet.
        Text(label.uppercase(), AstraTextStyle.Kicker, Modifier.clearAndSetSemantics {}, colors.inkMuted)
        BasicTextField(
            value,
            onChange,
            Modifier
                .fillMaxWidth()
                .background(colors.surfaceRaised, RoundedCornerShape(2.dp))
                .border(1.dp, colors.lineStrong, RoundedCornerShape(2.dp))
                .semantics { contentDescription = label },
            textStyle = AstraTextStyle.Body.style(colors.ink),
            keyboardOptions = keyboard,
            singleLine = true,
            cursorBrush = SolidColor(colors.signal),
            // Padding inside the field, so a tap anywhere in the box starts typing.
            decorationBox = { text -> Box(Modifier.padding(12.dp)) { text() } },
        )
    }
}

/** A box for a few lines of the person's own words. It says its name to a screen reader. */
@Composable
fun Editor(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    minLines: Int = 3,
    maxLines: Int = 8,
) {
    val colors = LocalColors.current
    BasicTextField(
        value,
        onChange,
        modifier
            .fillMaxWidth()
            .background(colors.surfaceRaised, RoundedCornerShape(2.dp))
            .border(1.dp, colors.lineStrong, RoundedCornerShape(2.dp))
            .semantics { contentDescription = label },
        textStyle = AstraTextStyle.Body.style(colors.ink),
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        minLines = minLines,
        maxLines = maxLines,
        cursorBrush = SolidColor(colors.signal),
        decorationBox = { text -> Box(Modifier.heightIn(min = 48.dp).padding(12.dp), Alignment.CenterStart) { text() } },
    )
}

/** Code, paths and branches: one width for every letter. */
val codeSpan = SpanStyle(fontFamily = geistMono, fontWeight = FontWeight.W500, fontSize = 13.sp)

@Composable
fun Code(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = LocalColors.current.ink,
    maxLines: Int = Int.MAX_VALUE,
) = BasicText(
    text,
    modifier,
    TextStyle(color = color, fontFamily = geistMono, fontWeight = FontWeight.W500, fontSize = 13.sp, lineHeight = 18.sp),
    overflow = TextOverflow.Ellipsis,
    maxLines = maxLines,
)

@Composable
fun Hairline(modifier: Modifier = Modifier, color: Color = LocalColors.current.line) {
    Box(modifier.fillMaxWidth().heightIn(1.dp, 1.dp).background(color))
}
