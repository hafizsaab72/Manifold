import React from "react";
import { ConnectScreen } from "../screens/ConnectScreen";
import { GenerateScreen } from "../screens/GenerateScreen";
import { MapScreen } from "../screens/MapScreen";
import { ReviewScreen } from "../screens/ReviewScreen";
import { ThemeProvider } from "../shared";
import { StoreProvider, useStore } from "../state";
import "./manifold.css";

/** Step flow: Connect → Map → Generate → Review. */
function Screens() {
    const { screen } = useStore();
    if (screen === "map") return <MapScreen />;
    if (screen === "generate") return <GenerateScreen />;
    if (screen === "review") return <ReviewScreen />;
    return <ConnectScreen />;
}

const App = () => (
    <ThemeProvider>
        <StoreProvider>
            <Screens />
        </StoreProvider>
    </ThemeProvider>
);

export default App;
