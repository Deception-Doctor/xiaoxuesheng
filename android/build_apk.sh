#!/usr/bin/env bash
set -euo pipefail

if ! command -v unzip >/dev/null 2>&1 || ! command -v zip >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq --no-install-recommends unzip zip curl ca-certificates >/dev/null
fi

WORK="/tmp/android-build"
PROJ="$WORK/proj"
SDK="$WORK/sdk"
OUT="$WORK/out"
mkdir -p "$SDK/cmdline-tools" "$OUT/gen" "$OUT/obj" "$OUT/dex"

# 1. Convert logo.jpg -> res/mipmap-xxhdpi/ic_launcher.png using Java ImageIO (no extra deps)
mkdir -p "$PROJ/res/mipmap-xxhdpi"
cat > "$WORK/ResizeLogo.java" << 'EOF'
import javax.imageio.ImageIO;
import java.awt.*;
import java.awt.image.BufferedImage;
import java.io.File;

public class ResizeLogo {
    public static void main(String[] args) throws Exception {
        BufferedImage src = ImageIO.read(new File(args[0]));
        BufferedImage dst = new BufferedImage(192, 192, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = dst.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
        g.drawImage(src, 0, 0, 192, 192, null);
        g.dispose();
        ImageIO.write(dst, "png", new File(args[1]));
    }
}
EOF
javac "$WORK/ResizeLogo.java"
java -cp "$WORK" ResizeLogo "$PROJ/assets/www/logo.jpg" "$PROJ/res/mipmap-xxhdpi/ic_launcher.png"

# 2. Download Android commandlinetools if not present
if [ ! -d "$SDK/cmdline-tools/latest" ]; then
  curl -fsSL -o "$WORK/cmdline-tools.zip" \
    "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip"
  unzip -q "$WORK/cmdline-tools.zip" -d "$SDK/cmdline-tools"
  mv "$SDK/cmdline-tools/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -f "$WORK/cmdline-tools.zip"
fi

# 3. Install minimal platform + build-tools
set +o pipefail
yes | "$SDK/cmdline-tools/latest/bin/sdkmanager" --sdk_root="$SDK" \
  "platforms;android-34" "build-tools;34.0.0" >/dev/null
set -o pipefail

BT="$SDK/build-tools/34.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"

# 4. Compile resources with aapt2
"$BT/aapt2" compile --dir "$PROJ/res" -o "$OUT/res.zip"
"$BT/aapt2" link \
  -o "$OUT/unsigned.apk" \
  -I "$PLATFORM" \
  --manifest "$PROJ/AndroidManifest.xml" \
  --java "$OUT/gen" \
  -A "$PROJ/assets" \
  "$OUT/res.zip"

# 5. Compile Java -> class -> classes.dex
javac --release 8 -cp "$PLATFORM" -d "$OUT/obj" \
  "$OUT/gen/com/xiaoxuesheng/wordgame/R.java" \
  "$PROJ/src/com/xiaoxuesheng/wordgame/MainActivity.java"

"$BT/d8" --lib "$PLATFORM" --min-api 24 --output "$OUT/dex" \
  $(find "$OUT/obj" -name '*.class')

# 6. Package classes.dex into APK, zipalign, and sign
cd "$OUT/dex"
zip -q -u "$OUT/unsigned.apk" classes.dex
"$BT/zipalign" -f 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"

KEYSTORE="$PROJ/xiaoxuesheng.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" \
    -storepass android -alias xiaoxuesheng -keypass android \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Xiaoxuesheng,O=Edu,C=CN" >/dev/null 2>&1
fi

"$BT/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --ks-key-alias xiaoxuesheng \
  --key-pass pass:android \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$OUT/xiaoxuesheng.apk" \
  "$OUT/aligned.apk"

"$BT/apksigner" verify --print-certs "$OUT/xiaoxuesheng.apk"
ls -lh "$OUT/xiaoxuesheng.apk"
