import React, { useState } from "react";
import {
  Button,
  Image,
  SafeAreaView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import sampleImage from "./sample-image";

export default function App() {
  const [signed, sign] = useState(false);
  const [receipt, record] = useState(false);
  const [photo, view] = useState(false);
  const leave = () => {
    view(false);
    record(false);
    sign(false);
  };
  return (
    <SafeAreaView style={s.safe}>
      <View style={s.panel}>
        <Text style={s.label}>SYNTHETIC DATA · NO LIVE BACKEND</Text>
        <Text accessibilityRole="header" style={s.title}>
          Verdant POS Cloud Pilot
        </Text>
        {signed ? (
          <>
            <Text accessibilityRole="header" style={s.heading}>
              Demo shop inventory
            </Text>
            <Text>Demo rice • Stock: {receipt ? "8" : "10"}</Text>
            <Button title="View sample photo" onPress={() => view(true)} />
            {photo && (
              <View>
                <Image
                  source={{ uri: sampleImage }}
                  accessibilityLabel="Illustrated sample rice bag"
                  style={s.image}
                />
                <Text>Sample photo shown</Text>
              </View>
            )}
            <Button
              title={receipt ? "Retry same demo sale" : "Record demo sale"}
              onPress={() => record(true)}
            />
            {receipt && (
              <Text accessibilityLiveRegion="polite">
                Demo receipt 001 • Stock: 8
              </Text>
            )}
            <Button title="Sign out" onPress={leave} />
          </>
        ) : (
          <Button title="Enter demo shop" onPress={() => sign(true)} />
        )}
      </View>
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: "#e7efe9",
    paddingTop: 48,
    paddingHorizontal: 16,
  },
  panel: { backgroundColor: "#fff", padding: 24, borderRadius: 16, gap: 12 },
  label: { fontWeight: "700", fontSize: 11, color: "#226451" },
  title: { fontSize: 26, fontWeight: "700", color: "#102c22" },
  heading: { fontSize: 18, fontWeight: "600" },
  image: { width: 90, height: 90 },
});
